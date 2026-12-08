import type { FastifyInstance } from "fastify";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { Uuid } from "@kazini/shared";
import { runs, webhookTriggers, workflows, workflowVersions } from "../db/schema.js";
import { requireOrg } from "../lib/auth.js";
import { randomToken, safeEqual, sha256 } from "../lib/crypto.js";
import { AppError, conflict, notFound, parse } from "../lib/errors.js";
import { decodeCursor, keyset, keysetOrder, PageQuery, toPage } from "../lib/pagination.js";
import { runOut, workflowOut } from "../lib/serialize.js";
import { assertPublishable, deriveTrigger, parseGraph, referenceIssues } from "../lib/workflow-validate.js";
import { createRun, enqueueOrFail } from "../lib/runs.js";

const IdParam = z.object({ id: Uuid });
const Input = z.record(z.string(), z.unknown()).refine((v) => JSON.stringify(v).length <= 256_000, "input too large");
const HOOK_HEADERS = ["content-type", "user-agent", "x-request-id", "x-github-event", "x-event-type"];

export async function workflowRoutes(app: FastifyInstance) {
  const { database, enqueuer } = app.kz;

  app.get("/v1/workflows", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const q = parse(PageQuery.extend({ status: z.enum(["draft", "active", "archived"]).optional() }), req.query, "query");
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select().from(workflows).where(and(eq(workflows.orgId, a.orgId), q.status ? eq(workflows.status, q.status) : undefined,
        keyset(workflows.createdAt, workflows.id, decodeCursor(q.cursor)))).orderBy(...keysetOrder(workflows.createdAt, workflows.id)).limit(q.limit + 1);
      return toPage(rows, q.limit, (w) => workflowOut(w, { withGraph: false }));
    });
  });

  app.post("/v1/workflows", { config: { permission: "workflows.edit", action: "workflows.create" }, bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const a = requireOrg(req);
    const body = parse(z.object({ name: z.string().trim().min(1).max(120), description: z.string().max(4000).default(""), graph: z.unknown().optional() }), req.body);
    const graph = parseGraph(body.graph ?? { nodes: [], edges: [] });
    const w = await database.withOrg(a.orgId, async (tx) => {
      const [row] = await tx.insert(workflows).values({ orgId: a.orgId, name: body.name, description: body.description, graph, trigger: deriveTrigger(graph), createdBy: a.userId }).returning();
      return row!;
    });
    req.audit = { targetType: "workflow", targetId: w.id };
    reply.status(201);
    return { workflow: workflowOut(w) };
  });

  app.get("/v1/workflows/:id", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const [w] = await tx.select().from(workflows).where(and(eq(workflows.orgId, a.orgId), eq(workflows.id, id))).limit(1);
      if (!w) throw notFound("Workflow");
      const versions = await tx.select({ version: workflowVersions.version, publishedBy: workflowVersions.publishedBy, createdAt: workflowVersions.createdAt })
        .from(workflowVersions).where(and(eq(workflowVersions.orgId, a.orgId), eq(workflowVersions.workflowId, id))).orderBy(desc(workflowVersions.version)).limit(50);
      const [hook] = await tx.select({ pathToken: webhookTriggers.pathToken }).from(webhookTriggers).where(and(eq(webhookTriggers.orgId, a.orgId), eq(webhookTriggers.workflowId, id))).limit(1);
      return {
        workflow: workflowOut(w),
        versions: versions.map((v) => ({ ...v, createdAt: v.createdAt.toISOString() })),
        webhook: hook ? { path: `/v1/hooks/${hook.pathToken}`, url: `${app.kz.config.API_URL}/v1/hooks/${hook.pathToken}`, secretHeader: "x-kz-webhook-secret" } : null,
      };
    });
  });

  app.patch("/v1/workflows/:id", { config: { permission: "workflows.edit", action: "workflows.update" }, bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(z.object({
      name: z.string().trim().min(1).max(120).optional(), description: z.string().max(4000).optional(), graph: z.unknown().optional(),
      status: z.enum(["draft", "archived"]).optional(),
    }).strict(), req.body);
    const graph = body.graph !== undefined ? parseGraph(body.graph) : undefined;
    const changes = {
      ...(body.name ? { name: body.name } : {}), ...(body.description !== undefined ? { description: body.description } : {}),
      ...(graph ? { graph } : {}), ...(body.status ? { status: body.status } : {}),
    };
    if (Object.keys(changes).length === 0) throw new AppError(400, "validation_error", "Nothing to update");
    return database.withOrg(a.orgId, async (tx) => {
      const [row] = await tx.update(workflows).set(changes).where(and(eq(workflows.orgId, a.orgId), eq(workflows.id, id))).returning();
      if (!row) throw notFound("Workflow");
      req.audit = { targetType: "workflow", targetId: id, data: { fields: Object.keys(body) } };
      return { workflow: workflowOut(row) };
    });
  });

  // Hard delete of the definition, versions and webhook; historic runs/usage are retained for billing.
  app.delete("/v1/workflows/:id", { config: { permission: "workflows.publish", action: "workflows.delete" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    await database.withOrg(a.orgId, async (tx) => {
      const [row] = await tx.delete(workflows).where(and(eq(workflows.orgId, a.orgId), eq(workflows.id, id))).returning({ id: workflows.id });
      if (!row) throw notFound("Workflow");
    });
    req.audit = { targetType: "workflow", targetId: id };
    return { ok: true };
  });

  app.post("/v1/workflows/:id/publish", { config: { permission: "workflows.publish", action: "workflows.publish" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const opts = parse(z.object({ rotateWebhookSecret: z.boolean().default(false) }), req.body ?? {});
    return database.withOrg(a.orgId, async (tx) => {
      const [w] = await tx.select().from(workflows).where(and(eq(workflows.orgId, a.orgId), eq(workflows.id, id))).for("update").limit(1);
      if (!w) throw notFound("Workflow");
      const graph = parseGraph(w.graph);
      assertPublishable(graph, await referenceIssues(tx, a.orgId, graph));
      const trigger = deriveTrigger(graph);
      const version = w.version + 1;
      await tx.insert(workflowVersions).values({ orgId: a.orgId, workflowId: id, version, graph, trigger, publishedBy: a.userId });
      const [row] = await tx.update(workflows).set({ version, status: "active", trigger }).where(and(eq(workflows.orgId, a.orgId), eq(workflows.id, id))).returning();

      let webhook: { path: string; url: string; secret?: string; secretHeader: string } | null = null;
      const [hook] = await tx.select().from(webhookTriggers).where(and(eq(webhookTriggers.orgId, a.orgId), eq(webhookTriggers.workflowId, id))).limit(1);
      if (trigger.type === "webhook" || trigger.type === "email") {
        let pathToken = hook?.pathToken;
        let secret: string | undefined;
        if (!hook) {
          pathToken = randomToken(24); secret = randomToken(32);
          await tx.insert(webhookTriggers).values({ orgId: a.orgId, workflowId: id, pathToken, secretHash: sha256(secret) });
        } else if (opts.rotateWebhookSecret) {
          secret = randomToken(32);
          await tx.update(webhookTriggers).set({ secretHash: sha256(secret) }).where(and(eq(webhookTriggers.orgId, a.orgId), eq(webhookTriggers.id, hook.id)));
        }
        // The secret is only ever returned here, once.
        const suffix = trigger.type === "email" ? "/email" : "";
        webhook = { path: `/v1/hooks/${pathToken}${suffix}`, url: `${app.kz.config.API_URL}/v1/hooks/${pathToken}${suffix}`, secretHeader: "x-kz-webhook-secret", ...(secret ? { secret } : {}) };
      } else if (hook) {
        await tx.delete(webhookTriggers).where(and(eq(webhookTriggers.orgId, a.orgId), eq(webhookTriggers.id, hook.id)));
      }
      req.audit = { targetType: "workflow", targetId: id, data: { version } };
      return { workflow: workflowOut(row!), version, webhook };
    });
  });

  app.post("/v1/workflows/:id/run", { config: { permission: "workflows.run", action: "workflows.run" } }, async (req, reply) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(z.object({ input: Input.default({}) }), req.body ?? {});
    const created = await database.withOrg(a.orgId, (tx) => createRun(tx, { orgId: a.orgId, kind: "workflow", refId: id, input: body.input, triggeredBy: a.userId }));
    await enqueueOrFail(database, enqueuer, a.orgId, created.runId, created.job);
    req.audit = { targetType: "run", targetId: created.runId, data: { workflowId: id } };
    reply.status(201);
    return { runId: created.runId, status: "queued" };
  });

  app.get("/v1/workflows/:id/runs", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const q = parse(PageQuery, req.query, "query");
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select().from(runs).where(and(eq(runs.orgId, a.orgId), eq(runs.kind, "workflow"), eq(runs.refId, id),
        keyset(runs.createdAt, runs.id, decodeCursor(q.cursor)))).orderBy(...keysetOrder(runs.createdAt, runs.id)).limit(q.limit + 1);
      return toPage(rows, q.limit, runOut);
    });
  });

  // ---- Public webhook trigger ----
  app.post("/v1/hooks/:pathToken", {
    config: {
      public: true, csrf: false, action: "hooks.trigger",
      rateLimit: { max: 60, timeWindow: "1 minute", keyGenerator: (req) => `hook:${(req.params as { pathToken?: string }).pathToken ?? ""}:${req.ip}` },
    },
    bodyLimit: 512 * 1024,
  }, async (req, reply) => {
    const { pathToken } = parse(z.object({ pathToken: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/) }), req.params, "params");
    const secretHdr = req.headers["x-kz-webhook-secret"];
    const secret = Array.isArray(secretHdr) ? secretHdr[0] : secretHdr;
    const [hook] = await database.db.execute<{ id: string; org_id: string; workflow_id: string; secret_hash: string }>(sql`select * from kz_webhook_by_path(${pathToken})`);
    // Same response for unknown token and bad secret.
    if (!hook || !secret || !safeEqual(sha256(secret), hook.secret_hash)) throw new AppError(401, "unauthorized", "Invalid webhook credentials");
    const headers = Object.fromEntries(HOOK_HEADERS.filter((h) => typeof req.headers[h] === "string").map((h) => [h, req.headers[h] as string]));
    const input = { body: req.body ?? null, query: req.query ?? {}, headers };
    if (JSON.stringify(input).length > 512 * 1024) throw new AppError(413, "payload_too_large", "Payload too large");
    const created = await database.withOrg(hook.org_id, async (tx) => {
      const [w] = await tx.select({ status: workflows.status }).from(workflows).where(and(eq(workflows.orgId, hook.org_id), eq(workflows.id, hook.workflow_id))).limit(1);
      if (!w || w.status !== "active") throw conflict("Workflow is not active", "workflow_inactive");
      return createRun(tx, { orgId: hook.org_id, kind: "workflow", refId: hook.workflow_id, input });
    });
    await enqueueOrFail(database, enqueuer, hook.org_id, created.runId, created.job);
    req.audit = { orgId: hook.org_id, userId: null, targetType: "run", targetId: created.runId, data: { workflowId: hook.workflow_id, via: "webhook" } };
    reply.status(202);
    return { runId: created.runId, status: "queued" };
  });
  // ---- Public "email arrives" trigger ----
  // The customer's mail system (a forwarding rule, or an inbound-parse service such as Postmark, Mailgun or SendGrid) POSTs each
  // message here as JSON. Same URL token and secret header as the webhook trigger; only workflows whose trigger is "email" accept it.
  const EmailIn = z.object({
    from: z.union([z.string(), z.object({ email: z.string().optional(), address: z.string().optional(), name: z.string().optional() }).passthrough()]).optional(),
    to: z.union([z.string(), z.array(z.unknown())]).optional(),
    subject: z.string().max(1000).optional(), text: z.string().max(200_000).optional(), html: z.string().max(400_000).optional(),
    messageId: z.string().max(500).optional(),
  }).passthrough();
  const addr = (v: unknown): string => {
    if (typeof v === "string") return v.slice(0, 320);
    if (v && typeof v === "object") { const o = v as Record<string, unknown>; return String(o.email ?? o.address ?? "").slice(0, 320); }
    return "";
  };
  app.post("/v1/hooks/:pathToken/email", {
    config: {
      public: true, csrf: false, action: "hooks.email",
      rateLimit: { max: 60, timeWindow: "1 minute", keyGenerator: (req) => `hook:${(req.params as { pathToken?: string }).pathToken ?? ""}:${req.ip}` },
    },
    bodyLimit: 1024 * 1024,
  }, async (req, reply) => {
    const { pathToken } = parse(z.object({ pathToken: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/) }), req.params, "params");
    const secretHdr = req.headers["x-kz-webhook-secret"];
    const secret = Array.isArray(secretHdr) ? secretHdr[0] : secretHdr;
    const [hook] = await database.db.execute<{ id: string; org_id: string; workflow_id: string; secret_hash: string }>(sql`select * from kz_webhook_by_path(${pathToken})`);
    if (!hook || !secret || !safeEqual(sha256(secret), hook.secret_hash)) throw new AppError(401, "unauthorized", "Invalid webhook credentials");
    const m = parse(EmailIn, req.body ?? {});
    const email = {
      from: addr(m.from), to: Array.isArray(m.to) ? m.to.map(addr).filter(Boolean).slice(0, 50) : addr(m.to) ? [addr(m.to)] : [],
      subject: m.subject ?? "", text: m.text ?? "", html: m.html ?? "", messageId: m.messageId ?? null, receivedAt: new Date().toISOString(),
    };
    const out = await database.withOrg(hook.org_id, async (tx) => {
      const [w] = await tx.select({ status: workflows.status, trigger: workflows.trigger }).from(workflows).where(and(eq(workflows.orgId, hook.org_id), eq(workflows.id, hook.workflow_id))).limit(1);
      if (!w || w.status !== "active") throw conflict("Workflow is not active", "workflow_inactive");
      if (w.trigger.type !== "email") throw conflict("This workflow does not start from email", "workflow_not_email");
      const cfg = (w.trigger.config ?? {}) as Record<string, unknown>;
      const fromHas = String(cfg.fromContains ?? "").trim().toLowerCase(), subjHas = String(cfg.subjectContains ?? "").trim().toLowerCase();
      if ((fromHas && !email.from.toLowerCase().includes(fromHas)) || (subjHas && !email.subject.toLowerCase().includes(subjHas))) return null;
      return createRun(tx, { orgId: hook.org_id, kind: "workflow", refId: hook.workflow_id, input: { body: email, email, query: {}, headers: {} } });
    });
    if (!out) { reply.status(202); return { ignored: true }; }
    await enqueueOrFail(database, enqueuer, hook.org_id, out.runId, out.job);
    req.audit = { orgId: hook.org_id, userId: null, targetType: "run", targetId: out.runId, data: { workflowId: hook.workflow_id, via: "email" } };
    reply.status(202);
    return { runId: out.runId, status: "queued" };
  });
}
