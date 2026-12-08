import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { AgentCategory, AssignTaskInput, can, CreateHireInput, HireStatus, SelectableHarness, ToolGrant, Uuid, type ToolGrant as ToolGrantT } from "@kazini/shared";
import type { Tx } from "../db/client.js";
import { agentTemplates, credentials, divisionTemplates, hires, orgs, runs } from "../db/schema.js";
import { requireOrg } from "../lib/auth.js";
import { badRequest, conflict, forbidden, notFound, parse } from "../lib/errors.js";
import { keyset, keysetOrder, PageQuery, decodeCursor, toPage } from "../lib/pagination.js";
import { divisionTemplateOut, hireOut, runOut, templateOut } from "../lib/serialize.js";
import { createRun, enqueueOrFail } from "../lib/runs.js";

const IdParam = z.object({ id: Uuid });
import { createGatewayKey, gatewayEndpoints, keyOut } from "./gateway-keys.js";
const isAdmin = (role: string) => role === "owner" || role === "admin";

export async function assertGrantCredentials(tx: Tx, orgId: string, grants: ToolGrantT[]) {
  const ids = [...new Set(grants.map((g) => g.credentialId).filter((x): x is string => Boolean(x)))];
  if (!ids.length) return;
  const rows = await tx.select({ id: credentials.id, connector: credentials.connector }).from(credentials).where(and(eq(credentials.orgId, orgId), inArray(credentials.id, ids)));
  if (rows.length !== ids.length) throw badRequest("toolGrants reference an unknown credential");
  // A credential is bound to the connector it was created for: attaching e.g. a Slack token to the
  // generic http connector would let anyone with hires.manage send the secret to any host.
  const byId = new Map(rows.map((r) => [r.id, r.connector]));
  for (const g of grants) {
    if (g.credentialId && byId.get(g.credentialId) !== g.connector) {
      throw badRequest(`Credential ${g.credentialId} belongs to connector "${byId.get(g.credentialId)}" and cannot be used with "${g.connector}"`);
    }
  }
}

const MAIL_CONNECTORS = new Set(["gmail", "outlook-mail", "imap"]);
/**
 * Mailbox agents work on one person's mailbox: every mail credential they use must have been created
 * by the user the agent was hired for. Otherwise an admin could point Email Manager at a colleague's inbox.
 */
export async function assertMailboxOwnership(tx: Tx, orgId: string, ownerUserId: string, grants: ToolGrantT[]) {
  const ids = [...new Set(grants.filter((g) => MAIL_CONNECTORS.has(g.connector)).map((g) => g.credentialId).filter((x): x is string => Boolean(x)))];
  if (!ids.length) return;
  const rows = await tx.select({ id: credentials.id, createdBy: credentials.createdBy }).from(credentials).where(and(eq(credentials.orgId, orgId), inArray(credentials.id, ids)));
  if (rows.some((r) => r.createdBy !== ownerUserId)) throw forbidden("A mailbox agent can only use a mailbox connected by the person it works for");
}

const visibleTemplate = (orgId: string) => or(isNull(agentTemplates.orgId), eq(agentTemplates.orgId, orgId));

export async function catalogAndHireRoutes(app: FastifyInstance) {
  const { database, enqueuer } = app.kz;

  // ---- Catalog ----
  app.get("/v1/catalog/agents", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ q: z.string().trim().max(100).optional(), category: AgentCategory.optional() }), req.query, "query");
    return database.withOrg(a.orgId, async (tx) => {
      const conds: (SQL | undefined)[] = [visibleTemplate(a.orgId), eq(agentTemplates.published, true)];
      if (q.category) conds.push(eq(agentTemplates.category, q.category));
      if (q.q) {
        const like = `%${q.q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
        conds.push(or(ilike(agentTemplates.name, like), ilike(agentTemplates.title, like), ilike(agentTemplates.summary, like),
          sql`exists (select 1 from unnest(${agentTemplates.skills}) s where s ilike ${like})`));
      }
      const rows = await tx.select().from(agentTemplates).where(and(...conds)).orderBy(desc(agentTemplates.evalScore), asc(agentTemplates.name));
      return { items: rows.map((t) => templateOut(t)), nextCursor: null };
    });
  });

  app.get("/v1/catalog/agents/:id", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const [t] = await tx.select().from(agentTemplates).where(and(eq(agentTemplates.id, id), visibleTemplate(a.orgId))).limit(1);
      if (!t) throw notFound("Agent template");
      const [stats] = await tx.execute<{ hires: number }>(sql`select count(*)::int hires from hires where org_id = ${a.orgId} and template_id = ${id}`);
      return { template: templateOut(t, { withPrompt: true }), stats: { hiresInOrg: Number(stats?.hires ?? 0) } };
    });
  });

  app.post("/v1/catalog/agents", { config: { permission: "catalog.manage", action: "catalog.agents.create" } }, async (req, reply) => {
    const a = requireOrg(req);
    const body = parse(z.object({
      name: z.string().trim().min(2).max(80), title: z.string().trim().min(2).max(120), avatar: z.string().max(500).nullable().optional(),
      summary: z.string().max(2000).default(""), skills: z.array(z.string().max(60)).max(40).default([]),
      systemPrompt: z.string().min(20).max(20_000), defaultTools: z.array(ToolGrant).max(50).default([]),
      hourlyRateKes: z.number().min(0).max(100_000), model: z.string().max(100).optional(), category: AgentCategory,
      published: z.boolean().default(true),
    }), req.body);
    const slug = `${body.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50)}-${crypto.randomUUID().slice(0, 6)}`;
    const t = await database.withOrg(a.orgId, async (tx) => {
      await assertGrantCredentials(tx, a.orgId, body.defaultTools);
      const [row] = await tx.insert(agentTemplates).values({
        orgId: a.orgId, slug, name: body.name, title: body.title, avatar: body.avatar ?? null, summary: body.summary, skills: body.skills,
        systemPrompt: body.systemPrompt, defaultTools: body.defaultTools, hourlyRateKes: body.hourlyRateKes,
        model: body.model ?? app.kz.config.LITELLM_MODEL, category: body.category, published: body.published,
      }).returning();
      return row!;
    });
    req.audit = { targetType: "agent_template", targetId: t.id };
    reply.status(201);
    return { template: templateOut(t, { withPrompt: true }) };
  });

  app.get("/v1/catalog/divisions", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select().from(divisionTemplates)
        .where(or(isNull(divisionTemplates.orgId), eq(divisionTemplates.orgId, a.orgId)))
        .orderBy(desc(divisionTemplates.showcase), asc(divisionTemplates.name));
      const tplIds = [...new Set(rows.flatMap((d) => d.structure.roles.map((r) => r.templateId)))];
      const tpls = tplIds.length ? await tx.select().from(agentTemplates).where(and(inArray(agentTemplates.id, tplIds), visibleTemplate(a.orgId))) : [];
      const byId = new Map(tpls.map((t) => [t.id, t]));
      return {
        items: rows.map((d) => {
          const roles = d.structure.roles.map((r) => {
            const t = byId.get(r.templateId);
            return { ...r, agent: t ? { name: t.name, title: t.title, avatar: t.avatar, hourlyRateKes: Number(t.hourlyRateKes), evalScore: t.evalScore === null ? null : Number(t.evalScore) } : null };
          });
          return { ...divisionTemplateOut(d), structure: { roles }, combinedHourlyRateKes: roles.reduce((s, r) => s + (r.agent?.hourlyRateKes ?? 0), 0) };
        }),
        nextCursor: null,
      };
    });
  });

  // ---- Harnesses: what an agent can run on, and which models the org calls "strong" (a recommendation, never an automatic switch) ----
  app.get("/v1/harnesses", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => {
      const [o] = await tx.select({ settings: orgs.settings }).from(orgs).where(eq(orgs.id, a.orgId)).limit(1);
      const configured = ((o?.settings ?? {}) as { harness?: { strongModels?: unknown } }).harness?.strongModels;
      const strongModels = Array.isArray(configured) ? configured.filter((m): m is string => typeof m === "string") : app.kz.config.STRONG_MODELS.split(",").map((m) => m.trim()).filter(Boolean);
      return {
        items: [
          { id: "opencode", label: "OpenCode", default: true, enabled: app.kz.config.OPENCODE_ENABLED },
          { id: "handsfree", label: "Handsfree", default: false, enabled: app.kz.config.HANDSFREE_ENABLED },
        ],
        strongModels, strongModelsConfigured: Array.isArray(configured),
      };
    });
  });

  // ---- Hires ----
  app.get("/v1/hires", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const q = parse(PageQuery.extend({ status: HireStatus.optional(), divisionId: Uuid.optional() }), req.query, "query");
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select({ h: hires, t: { name: agentTemplates.name, title: agentTemplates.title, avatar: agentTemplates.avatar, category: agentTemplates.category, harness: agentTemplates.harness } })
        .from(hires).innerJoin(agentTemplates, eq(agentTemplates.id, hires.templateId))
        .where(and(eq(hires.orgId, a.orgId), q.status ? eq(hires.status, q.status) : undefined, q.divisionId ? eq(hires.divisionId, q.divisionId) : undefined,
          keyset(hires.createdAt, hires.id, decodeCursor(q.cursor))))
        .orderBy(...keysetOrder(hires.createdAt, hires.id)).limit(q.limit + 1);
      return toPage(rows.map((r) => ({ ...r, createdAt: r.h.createdAt, id: r.h.id })), q.limit, (r) => hireOut(r.h, r.t));
    });
  });

  app.post("/v1/hires", { config: { permission: "hires.create", action: "hires.create" } }, async (req, reply) => {
    const a = requireOrg(req);
    const body = parse(CreateHireInput, req.body);
    if (body.autoApprove && !isAdmin(a.role)) throw forbidden("Only admins can enable auto-approve");
    const h = await database.withOrg(a.orgId, async (tx) => {
      const [t] = await tx.select().from(agentTemplates).where(and(eq(agentTemplates.id, body.templateId), visibleTemplate(a.orgId))).limit(1);
      if (!t || !t.published) throw notFound("Agent template");
      await assertGrantCredentials(tx, a.orgId, body.toolGrants);
      if (t.features.includes("mailbox")) await assertMailboxOwnership(tx, a.orgId, a.userId, body.toolGrants);
      if (body.harness && t.harness === "native") throw badRequest("This agent runs on the Kazini loop and cannot be switched to another harness");
      const [row] = await tx.insert(hires).values({
        orgId: a.orgId, templateId: t.id, hiredBy: a.userId, displayName: body.displayName ?? t.name, ...(body.harness ? { harness: body.harness } : {}),
        hourlyRateKes: Number(t.hourlyRateKes), budgetCapKes: body.budgetCapKes,
        toolGrants: body.toolGrants.length ? body.toolGrants : t.defaultTools, autoApprove: body.autoApprove,
      }).returning();
      // IDE agents hand the hirer their first gateway key; the plaintext is shown only in this response.
      const first = t.features.includes("gateway") ? await createGatewayKey(tx, { orgId: a.orgId, hireId: row!.id, userId: a.userId, label: "First key" }) : null;
      return { row: row!, t, first };
    });
    req.audit = { targetType: "hire", targetId: h.row.id };
    reply.status(201);
    return { hire: hireOut(h.row, h.t), ...(h.first ? { gatewayKey: { key: h.first.key, shownOnce: true, ...keyOut(h.first.row) }, endpoints: gatewayEndpoints(app.kz.config.GATEWAY_PUBLIC_URL, req) } : {}) };
  });

  app.get("/v1/hires/:id", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const [h] = await tx.select().from(hires).where(and(eq(hires.orgId, a.orgId), eq(hires.id, id))).limit(1);
      if (!h) throw notFound("Hire");
      const [t] = await tx.select().from(agentTemplates).where(eq(agentTemplates.id, h.templateId)).limit(1);
      const [s] = await tx.execute<{ runs: number; succeeded: number; failed: number; cost: string; charge: string }>(sql`
        select count(*)::int runs, count(*) filter (where status = 'succeeded')::int succeeded,
          count(*) filter (where status in ('failed','budget_exhausted'))::int failed,
          coalesce(sum(cost_usd),0) cost, coalesce(sum(charge_kes),0) charge
        from runs where org_id = ${a.orgId} and kind = 'agent' and ref_id = ${id}`);
      const recent = await tx.select().from(runs).where(and(eq(runs.orgId, a.orgId), eq(runs.kind, "agent"), eq(runs.refId, id)))
        .orderBy(desc(runs.createdAt)).limit(10);
      const total = Number(s?.runs ?? 0);
      return {
        hire: hireOut(h, t),
        template: t ? templateOut(t) : null,
        stats: {
          runs: total, succeeded: Number(s?.succeeded ?? 0), failed: Number(s?.failed ?? 0),
          successRate: total ? Math.round((Number(s?.succeeded ?? 0) / total) * 1000) / 10 : null,
          activeHours: Math.round((Number(h.activeSeconds) / 3600) * 100) / 100, spentKes: Number(h.spentKes),
          budgetRemainingKes: Math.max(0, Number(h.budgetCapKes) - Number(h.spentKes)), tokenCostUsd: Number(Number(s?.cost ?? 0).toFixed(6)),
        },
        recentRuns: recent.map(runOut),
      };
    });
  });

  app.patch("/v1/hires/:id", { config: { permission: "hires.manage", action: "hires.update" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(z.object({
      status: z.enum(["active", "paused"]).optional(), budgetCapKes: z.number().positive().max(10_000_000).optional(),
      toolGrants: z.array(ToolGrant).max(100).optional(), autoApprove: z.boolean().optional(),
      displayName: z.string().trim().min(1).max(80).optional(), notes: z.string().max(4000).nullable().optional(),
      rating: z.number().min(0).max(5).nullable().optional(),
      /** null = back to the template's harness */
      harness: SelectableHarness.nullable().optional(),
    }).strict(), req.body);
    if (body.autoApprove !== undefined && !isAdmin(a.role)) throw forbidden("Only admins can change auto-approve");
    if (body.budgetCapKes !== undefined && !can(a.role, "benefits.view")) throw forbidden("Only admins can change a budget");
    return database.withOrg(a.orgId, async (tx) => {
      const [h] = await tx.select().from(hires).where(and(eq(hires.orgId, a.orgId), eq(hires.id, id))).limit(1);
      if (!h) throw notFound("Hire");
      if (h.status === "released") throw conflict("Hire has been released", "hire_released");
      if (body.harness) {
        const [ht] = await tx.select({ harness: agentTemplates.harness }).from(agentTemplates).where(eq(agentTemplates.id, h.templateId)).limit(1);
        if (ht?.harness === "native") throw badRequest("This agent runs on the Kazini loop and cannot be switched to another harness");
      }
      if (body.toolGrants) {
        await assertGrantCredentials(tx, a.orgId, body.toolGrants);
        const [tt] = await tx.select({ features: agentTemplates.features }).from(agentTemplates).where(eq(agentTemplates.id, h.templateId)).limit(1);
        if (tt?.features.includes("mailbox")) await assertMailboxOwnership(tx, a.orgId, h.hiredBy ?? "", body.toolGrants);
      }
      const [row] = await tx.update(hires).set(body).where(and(eq(hires.orgId, a.orgId), eq(hires.id, id))).returning();
      req.audit = { targetType: "hire", targetId: id, data: { fields: Object.keys(body) } };
      const [rt] = await tx.select().from(agentTemplates).where(eq(agentTemplates.id, row!.templateId)).limit(1);
      return { hire: hireOut(row!, rt) };
    });
  });

  app.post("/v1/hires/:id/release", { config: { permission: "hires.manage", action: "hires.release" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const [row] = await tx.update(hires).set({ status: "released" }).where(and(eq(hires.orgId, a.orgId), eq(hires.id, id))).returning();
      if (!row) throw notFound("Hire");
      req.audit = { targetType: "hire", targetId: id };
      return { hire: hireOut(row) };
    });
  });

  app.post("/v1/hires/:id/tasks", { config: { permission: "hires.assign", action: "hires.assign_task" } }, async (req, reply) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(AssignTaskInput, req.body);
    const created = await database.withOrg(a.orgId, (tx) => createRun(tx, {
      orgId: a.orgId, kind: "agent", refId: id, input: body.input ?? {}, triggeredBy: a.userId,
      taskTitle: body.title, taskDescription: body.description,
    }));
    await enqueueOrFail(database, enqueuer, a.orgId, created.runId, created.job);
    req.audit = { targetType: "run", targetId: created.runId, data: { hireId: id, taskId: created.taskId } };
    reply.status(201);
    return { taskId: created.taskId, runId: created.runId, status: "queued" };
  });
}
