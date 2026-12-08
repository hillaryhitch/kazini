/**
 * Internal API (§9, §14.5) used by runtime. Guarded by a constant-time compare of x-kz-internal-token.
 * Tenant is always resolved server-side (from the run/task/approval id or a validated orgId) and every
 * query still runs through withOrg (RLS).
 */
import { alertRunStatus } from "../lib/desktop-runs.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  INTERNAL_TOKEN_HEADER, InternalCreateApproval, InternalCreateRun, InternalCreateTask, InternalMemoryEvents, InternalMemoryRecords,
  InternalMemorySearch, InternalTrailInput, RunEventsInput, RunUpdate, TaskStatus, UsageReport, Uuid,
} from "@kazini/shared";
import {
  agentTemplates, approvals, credentials, runArtifacts, customConnectors, divisions, hires, memoryEvents, orgs, runs, tasks, workflows,
} from "../db/schema.js";
import type { Tx } from "../db/client.js";
import { safeEqual } from "../lib/crypto.js";
import { AppError, notFound, parse, unauthorized } from "../lib/errors.js";
import { appendRunEvents, createRun, enqueueOrFail, latestVersionGraph, remainingKes, TERMINAL_RUN } from "../lib/runs.js";
import { recordUsage } from "../lib/billing.js";
import { credentialAad } from "../lib/vault.js";
import { requirementStatus } from "../lib/connections.js";
import { writeAudit } from "../lib/audit.js";
import { runOut, taskOut } from "../lib/serialize.js";
import { artifactOut, InternalArtifact, saveArtifact } from "./artifacts.js";
import { appendTrail } from "../lib/trail.js";
import { appendMemoryEvents, entitledNamespaces, getMemoryPolicy, invalidNamespaces, searchMemory, writeMemoryRecords } from "../lib/memory.js";

const IdParam = z.object({ id: Uuid });
const OrgQuery = z.object({ orgId: Uuid.optional() });
export const IDEMPOTENCY_HEADER = "x-kz-idempotency-key";

export async function internalRoutes(app: FastifyInstance) {
  const { database, config, enqueuer, vault, pricing, embedder } = app.kz;
  const memDeps = { config, embedder };

  app.addHook("onRequest", async (req) => {
    if (!(req.routeOptions.url ?? "").startsWith("/internal/")) return;
    const h = req.headers[INTERNAL_TOKEN_HEADER];
    const token = Array.isArray(h) ? h[0] : h;
    if (!safeEqual(token, config.KZ_INTERNAL_TOKEN)) throw unauthorized("Invalid internal token");
  });

  /**
   * Replay-safe handler: when the caller sends x-kz-idempotency-key, the first successful response
   * for (route, key) is stored for 24h and returned verbatim for retries.
   */
  async function idem<T>(req: FastifyRequest, reply: FastifyReply, fn: () => Promise<T>): Promise<T> {
    const h = req.headers[IDEMPOTENCY_HEADER];
    const key = Array.isArray(h) ? h[0] : h;
    if (!key) return fn();
    if (key.length > 200) throw new AppError(400, "bad_request", "Idempotency key too long");
    const route = `${req.method} ${req.routeOptions.url}`;
    const [hit] = await database.db.execute<{ status_code: number; response: T }>(sql`
      select status_code, response from idempotency_keys where route = ${route} and key = ${key} and created_at > now() - interval '24 hours'`);
    if (hit) { reply.status(hit.status_code).header("x-kz-idempotent-replay", "true"); return hit.response; }
    const result = await fn();
    const status = reply.statusCode || 200;
    if (status < 400) {
      await database.db.execute(sql`insert into idempotency_keys (route, key, status_code, response)
        values (${route}, ${key}, ${status}, ${JSON.stringify(result ?? null)}::jsonb)
        on conflict (route, key) do update set status_code = excluded.status_code, response = excluded.response, created_at = now()
        where idempotency_keys.created_at <= now() - interval '24 hours'`);
    }
    return result;
  }

  async function orgOf(kind: "run" | "task" | "approval", id: string, claimed?: string): Promise<string> {
    const [r] = await database.db.execute<{ org_id: string | null }>(sql`select kz_resource_org(${kind}, ${id}::uuid) as org_id`);
    if (!r?.org_id) throw notFound(kind[0]!.toUpperCase() + kind.slice(1));
    if (claimed && claimed !== r.org_id) throw notFound(kind[0]!.toUpperCase() + kind.slice(1));
    return r.org_id;
  }
  const ensureOrg = async (tx: Tx, orgId: string) => {
    const [o] = await tx.select({ id: orgs.id }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
    if (!o) throw notFound("Org");
  };

  async function hireContext(tx: Tx, orgId: string, hireId: string, divisionRemaining?: number) {
    const [row] = await tx.select({ h: hires, t: agentTemplates }).from(hires).innerJoin(agentTemplates, eq(agentTemplates.id, hires.templateId))
      .where(and(eq(hires.orgId, orgId), eq(hires.id, hireId))).limit(1);
    if (!row) return null;
    const own = remainingKes(row.h.budgetCapKes, row.h.spentKes);
    return {
      id: row.h.id, displayName: row.h.displayName, status: row.h.status, divisionId: row.h.divisionId,
      // Flattened template fields (what runtime reads) — template block kept for completeness.
      systemPrompt: row.t.systemPrompt, model: row.t.model, title: row.t.title, skills: row.t.skills, templateName: row.t.name,
      templateId: row.t.id, templateVersion: row.t.version, harness: row.h.harness ?? row.t.harness,
      hourlyRateKes: Number(row.h.hourlyRateKes), budgetCapKes: Number(row.h.budgetCapKes), spentKes: Number(row.h.spentKes),
      budgetRemainingKes: divisionRemaining === undefined ? own : Math.min(own, divisionRemaining),
      toolGrants: row.h.toolGrants, autoApprove: row.h.autoApprove,
      // Imported (external, untrusted) agents: what to call, with which vault credential, and how far to trust it.
      imported: row.t.kind === "imported" && row.t.importSource
        ? { type: row.t.importSource.type, connector: `agent-${row.t.importSource.type}`, config: row.t.importSource.config, credentialId: row.t.importCredentialId, risk: row.t.risk, dataAccess: row.t.dataAccess ?? [] }
        : null,
      template: {
        id: row.t.id, version: row.t.version, name: row.t.name, title: row.t.title, systemPrompt: row.t.systemPrompt, model: row.t.model,
        hourlyRateKes: Number(row.t.hourlyRateKes), skills: row.t.skills, category: row.t.category, defaultTools: row.t.defaultTools,
      },
    };
  }

  // ---- Run context ----
  app.get("/internal/runs/:id/context", { config: { internal: true } }, async (req) => {
    const { id } = parse(IdParam, req.params, "params");
    const { orgId: claimed } = parse(OrgQuery, req.query, "query");
    const orgId = await orgOf("run", id, claimed);
    return database.withOrg(orgId, async (tx) => {
      const [org] = await tx.select().from(orgs).where(eq(orgs.id, orgId)).limit(1);
      const [run] = await tx.select().from(runs).where(and(eq(runs.orgId, orgId), eq(runs.id, id))).limit(1);
      if (!org || !run) throw notFound("Run");
      const [task] = run.taskId ? await tx.select().from(tasks).where(and(eq(tasks.orgId, orgId), eq(tasks.id, run.taskId))).limit(1) : [];

      let divisionId: string | null = null;
      let hireId: string | null = null;
      if (run.kind === "agent") {
        hireId = run.refId;
        const [h] = await tx.select({ divisionId: hires.divisionId }).from(hires).where(and(eq(hires.orgId, orgId), eq(hires.id, hireId))).limit(1);
        divisionId = task?.divisionId ?? h?.divisionId ?? null;
      } else if (run.kind === "division") divisionId = run.refId;

      let division = null;
      let divRemaining: number | undefined;
      if (divisionId) {
        const [d] = await tx.select().from(divisions).where(and(eq(divisions.orgId, orgId), eq(divisions.id, divisionId))).limit(1);
        if (d) {
          divRemaining = remainingKes(d.budgetCapKes, d.spentKes);
          const memberIds = d.structure.roles.map((r) => r.hireId).filter((x): x is string => Boolean(x));
          const members = [];
          for (const mid of memberIds) {
            const hc = await hireContext(tx, orgId, mid, divRemaining);
            if (hc) members.push(hc);
          }
          division = {
            id: d.id, name: d.name, goal: d.goal, status: d.status, budgetCapKes: Number(d.budgetCapKes), spentKes: Number(d.spentKes),
            budgetRemainingKes: divRemaining, structure: d.structure, leadHireId: d.leadHireId, hires: members,
          };
        }
      }
      const hire = hireId ? await hireContext(tx, orgId, hireId, divRemaining) : (run.kind === "division" && division?.leadHireId ? await hireContext(tx, orgId, division.leadHireId, divRemaining) : null);

      let workflow = null;
      if (run.kind === "workflow") {
        const [w] = await tx.select().from(workflows).where(and(eq(workflows.orgId, orgId), eq(workflows.id, run.refId))).limit(1);
        const version = run.workflowVersion ?? w?.version ?? 0;
        const v = w ? await latestVersionGraph(tx, orgId, w.id, version) : null;
        if (w) workflow = { id: w.id, name: w.name, version, graph: v?.graph ?? w.graph, trigger: v?.trigger ?? w.trigger };
      }
      const custom = await tx.select({ key: customConnectors.key, manifest: customConnectors.manifest }).from(customConnectors).where(eq(customConnectors.orgId, orgId));

      // Root run for workflow child runs gives the workflow namespace.
      let workflowId: string | null = run.kind === "workflow" ? run.refId : null;
      if (!workflowId && run.parentRunId) {
        const [root] = await tx.execute<{ ref_id: string }>(sql`
          with recursive c as (select id, parent_run_id, kind, ref_id, 0 d from runs where org_id = ${orgId} and id = ${run.parentRunId}
            union all select r.id, r.parent_run_id, r.kind, r.ref_id, c.d + 1 from runs r join c on r.id = c.parent_run_id where r.org_id = ${orgId} and c.d < 8)
          select ref_id from c where kind = 'workflow' order by d limit 1`);
        workflowId = root?.ref_id ?? null;
      }
      const policy = await getMemoryPolicy(tx, orgId);
      const userId = run.triggeredBy ?? task?.createdByUserId ?? null;
      // Division members share the division run's session (short-term memory).
      let sessionId = run.id;
      if (run.kind === "agent" && run.parentRunId) {
        const [p] = await tx.select({ id: runs.id, kind: runs.kind }).from(runs).where(and(eq(runs.orgId, orgId), eq(runs.id, run.parentRunId))).limit(1);
        if (p?.kind === "division") sessionId = p.id;
      }
      const nsCandidates = entitledNamespaces({ orgId, hireId: hire?.id ?? null, divisionId, userId, workflowId });
      const invalid = await invalidNamespaces(tx, orgId, nsCandidates);

      const [tpl] = hire ? await tx.select({ req: agentTemplates.requiredConnections }).from(hires).innerJoin(agentTemplates, eq(agentTemplates.id, hires.templateId)).where(and(eq(hires.orgId, orgId), eq(hires.id, hire.id))).limit(1) : [];
      const connStatus = await requirementStatus(tx, orgId, userId, tpl?.req ?? []);
      return {
        connections: { required: connStatus.map((c) => c.requirement), missing: connStatus.filter((c) => !c.satisfied).map((c) => c.requirement) },
        org: { id: org.id, name: org.name, slug: org.slug, kind: org.kind, markupPct: Number(org.markupPct), currency: org.currency },
        run: runOut(run),
        task: task ? taskOut(task) : null,
        hire,
        division,
        workflow,
        customConnectors: custom,
        memory: {
          enabled: policy.enabled,
          namespaces: policy.enabled ? nsCandidates.filter((n) => !invalid.has(n)) : [],
          policy,
          userId,
          sessionId,
        },
      };
    });
  });

  app.get("/internal/runs/:id", { config: { internal: true } }, async (req) => {
    const { id } = parse(IdParam, req.params, "params");
    const orgId = await orgOf("run", id);
    const [r] = await database.withOrg(orgId, (tx) => tx.select().from(runs).where(and(eq(runs.orgId, orgId), eq(runs.id, id))).limit(1));
    if (!r) throw notFound("Run");
    return { id: r.id, orgId: r.orgId, kind: r.kind, status: r.status, output: r.output ?? null, error: r.error, taskId: r.taskId, parentRunId: r.parentRunId, finishedAt: r.finishedAt?.toISOString() ?? null };
  });

  app.patch("/internal/runs/:id", { config: { internal: true } }, async (req, reply) => idem(req, reply, async () => {
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(RunUpdate, req.body);
    const orgId = await orgOf("run", id);
    return database.withOrg(orgId, async (tx) => {
      const [cur] = await tx.select().from(runs).where(and(eq(runs.orgId, orgId), eq(runs.id, id))).for("update").limit(1);
      if (!cur) throw notFound("Run");
      // A terminal run never changes status again (a cancelled run stays cancelled; runtime should stop
      // when it sees a terminal status in the response).
      const status = TERMINAL_RUN.has(cur.status) ? undefined : body.status;
      const terminal = status && TERMINAL_RUN.has(status);
      const patch = {
        ...(status ? { status } : {}),
        ...(body.output !== undefined ? { output: body.output } : {}),
        ...(body.error !== undefined ? { error: body.error ? body.error.slice(0, 8000) : null } : {}),
        ...(body.startedAt ? { startedAt: new Date(body.startedAt) } : status === "running" && !cur.startedAt ? { startedAt: new Date() } : {}),
        ...(body.finishedAt ? { finishedAt: new Date(body.finishedAt) } : terminal && !cur.finishedAt ? { finishedAt: new Date() } : {}),
      };
      if (Object.keys(patch).length === 0) return { run: runOut(cur) };
      const [row] = await tx.update(runs).set(patch).where(and(eq(runs.orgId, orgId), eq(runs.id, id))).returning();
      // Desktop runs alert the hirer when they finish, fail or need input. An alert problem must never break the run update.
      try { await alertRunStatus(app, tx, row!, cur.status); } catch (e) { app.log.warn({ err: String(e) }, "run alert failed"); }
      return { run: runOut(row!) };
    });
  }));

  app.post("/internal/runs/:id/events", { config: { internal: true }, bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => idem(req, reply, async () => {
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(RunEventsInput, req.body);
    const orgId = await orgOf("run", id);
    return database.withOrg(orgId, (tx) => appendRunEvents(tx, orgId, id, body.events)).then((r) => ({ count: body.events.length, ...r }));
  }));

  app.post("/internal/runs/:id/artifacts", { config: { internal: true }, bodyLimit: 1024 * 1024 }, async (req, reply) => idem(req, reply, async () => {
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(InternalArtifact, req.body);
    const orgId = await orgOf("run", id);
    const row = await database.withOrg(orgId, (tx) => saveArtifact(tx, orgId, id, body));
    reply.status(201);
    return { artifact: artifactOut(row, false) };
  }));

  app.get("/internal/artifacts/:id", { config: { internal: true } }, async (req) => {
    const { id } = parse(IdParam, req.params, "params");
    const { orgId } = parse(z.object({ orgId: Uuid }), req.query, "query");
    const [row] = await database.withOrg(orgId, (tx) => tx.select().from(runArtifacts).where(and(eq(runArtifacts.orgId, orgId), eq(runArtifacts.id, id))).limit(1));
    if (!row) throw notFound("Artifact");
    return { artifact: artifactOut(row) };
  });

  app.post("/internal/runs", { config: { internal: true } }, async (req, reply) => idem(req, reply, async () => {
    const body = parse(InternalCreateRun, req.body);
    const created = await database.withOrg(body.orgId, async (tx) => {
      await ensureOrg(tx, body.orgId);
      return createRun(tx, {
        orgId: body.orgId, kind: body.kind, refId: body.refId, input: body.input, parentRunId: body.parentRunId ?? null,
        taskTitle: body.taskTitle, taskId: body.taskId ?? null,
      });
    }).catch(async (err) => {
      if (err instanceof AppError && err.code === "budget_exhausted" && body.parentRunId) {
        await database.withOrg(body.orgId, (tx) => appendTrail(tx, vault, body.orgId, [{
          runId: body.parentRunId!, kind: "policy.denied", actor: "system",
          summary: `Refused to start a ${body.kind} run: the target's budget is exhausted`,
          data: { reason: "budget_exhausted", source: "api.runs", kind: body.kind, refId: body.refId },
        }])).catch((e) => req.log.warn({ err: e }, "trail write failed"));
      }
      throw err;
    });
    await enqueueOrFail(database, enqueuer, body.orgId, created.runId, created.job);
    reply.status(201);
    return { runId: created.runId, taskId: created.taskId };
  }));

  // ---- Usage ----
  app.post("/internal/usage", { config: { internal: true } }, async (req, reply) => idem(req, reply, async () => {
    const body = parse(UsageReport, req.body);
    const runOrg = await orgOf("run", body.runId, body.orgId);
    return database.withOrg(runOrg, async (tx) => {
      const { exhaustedNow, ...r } = await recordUsage(tx, pricing, body);
      // Trail: the call that exhausts the budget is recorded as a policy denial of further work.
      if (exhaustedNow) {
        await appendTrail(tx, vault, runOrg, [{
          runId: body.runId, kind: "policy.denied", actor: "system",
          summary: `Budget exhausted after charging KES ${r.chargeKes.toFixed(2)} — further model calls are blocked`,
          data: { reason: "budget_exhausted", source: "api.usage", chargeKes: r.chargeKes, budgetRemainingKes: r.budgetRemainingKes, hireId: body.hireId ?? null, divisionId: body.divisionId ?? null },
        }]);
      }
      return r;
    });
  }));

  // ---- Tasks ----
  app.post("/internal/tasks", { config: { internal: true } }, async (req, reply) => idem(req, reply, async () => {
    const body = parse(InternalCreateTask, req.body);
    const row = await database.withOrg(body.orgId, async (tx) => {
      const [h] = await tx.select({ id: hires.id, divisionId: hires.divisionId }).from(hires).where(and(eq(hires.orgId, body.orgId), eq(hires.id, body.hireId))).limit(1);
      if (!h) throw notFound("Hire");
      if (body.divisionId && h.divisionId !== body.divisionId) throw new AppError(400, "bad_request", "Hire is not a member of that division");
      let parentHire: string | null = null;
      if (body.parentTaskId) {
        const [p] = await tx.select({ hireId: tasks.hireId }).from(tasks).where(and(eq(tasks.orgId, body.orgId), eq(tasks.id, body.parentTaskId))).limit(1);
        if (!p) throw notFound("Parent task");
        parentHire = p.hireId;
      }
      const [t] = await tx.insert(tasks).values({
        orgId: body.orgId, divisionId: body.divisionId, hireId: body.hireId, parentTaskId: body.parentTaskId,
        title: body.title.slice(0, 200), description: body.description.slice(0, 20_000), createdByHireId: parentHire,
      }).returning({ id: tasks.id });
      return t!;
    });
    reply.status(201);
    return { taskId: row.id };
  }));

  app.patch("/internal/tasks/:id", { config: { internal: true } }, async (req, reply) => idem(req, reply, async () => {
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(z.object({ status: TaskStatus.optional(), result: z.unknown().optional() }), req.body);
    const orgId = await orgOf("task", id);
    return database.withOrg(orgId, async (tx) => {
      const [t] = await tx.update(tasks).set({ ...(body.status ? { status: body.status } : {}), ...(body.result !== undefined ? { result: body.result } : {}) })
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, id))).returning();
      if (!t) throw notFound("Task");
      return { task: taskOut(t) };
    });
  }));

  // ---- Approvals ----
  app.post("/internal/approvals", { config: { internal: true } }, async (req, reply) => idem(req, reply, async () => {
    const body = parse(InternalCreateApproval, req.body);
    const runOrg = await orgOf("run", body.runId, body.orgId);
    const row = await database.withOrg(runOrg, async (tx) => {
      const [a] = await tx.insert(approvals).values({
        orgId: runOrg, runId: body.runId, requestedByHireId: body.hireId ?? null, action: { ...body.action, input: body.action.input ?? null }, reason: body.reason.slice(0, 4000),
      }).returning({ id: approvals.id });
      return a!;
    });
    reply.status(201);
    return { approvalId: row.id };
  }));

  app.get("/internal/approvals/:id", { config: { internal: true } }, async (req) => {
    const { id } = parse(IdParam, req.params, "params");
    const { orgId: claimed } = parse(OrgQuery, req.query, "query");
    const orgId = await orgOf("approval", id, claimed);
    const [a] = await database.withOrg(orgId, (tx) => tx.select().from(approvals).where(and(eq(approvals.orgId, orgId), eq(approvals.id, id))).limit(1));
    if (!a) throw notFound("Approval");
    return { id: a.id, status: a.status, comment: a.comment, decidedBy: a.decidedBy, decidedAt: a.decidedAt?.toISOString() ?? null, action: a.action };
  });

  // ---- Which connection should this run use for a connector? Own first, then org-shared. ----
  app.get("/internal/runs/:id/connection", { config: { internal: true } }, async (req) => {
    const { id } = parse(IdParam, req.params, "params");
    const { orgId: claimed, connector } = parse(z.object({ orgId: Uuid, connector: z.string().min(1).max(80) }), req.query, "query");
    const orgId = await orgOf("run", id, claimed);
    return database.withOrg(orgId, async (tx) => {
      const [run] = await tx.select({ by: runs.triggeredBy, taskId: runs.taskId }).from(runs).where(and(eq(runs.orgId, orgId), eq(runs.id, id))).limit(1);
      if (!run) throw notFound("Run");
      const rows = await tx.select({ id: credentials.id, scope: credentials.scope, createdBy: credentials.createdBy }).from(credentials)
        .where(and(eq(credentials.orgId, orgId), eq(credentials.connector, connector))).orderBy(desc(credentials.createdAt));
      const mine = run.by ? rows.find((r) => r.scope === "user" && r.createdBy === run.by) : undefined;
      const shared = rows.find((r) => r.scope === "org");
      return { credentialId: (mine ?? shared)?.id ?? null };
    });
  });

  // ---- Credentials (decrypted; audited) ----
  app.get("/internal/credentials/:id", { config: { internal: true } }, async (req: FastifyRequest) => {
    const { id } = parse(IdParam, req.params, "params");
    const { orgId, runId, connector } = parse(z.object({ orgId: Uuid, runId: Uuid.optional(), connector: z.string().min(1).max(80).optional() }), req.query, "query");
    let mismatch: string | null = null;
    let scopeDenied: string | null = null;
    const result = await database.withOrg(orgId, async (tx) => {
      const [c] = await tx.select().from(credentials).where(and(eq(credentials.orgId, orgId), eq(credentials.id, id))).limit(1);
      if (!c) throw notFound("Credential");
      // A private connection is only released to a run started by the person who connected it.
      if (c.scope === "user") {
        const [r] = runId ? await tx.select({ by: runs.triggeredBy }).from(runs).where(and(eq(runs.orgId, orgId), eq(runs.id, runId))).limit(1) : [];
        if (!r || r.by !== c.createdBy) { scopeDenied = c.connector; return null; }
      }
      // The caller names the connector it will hand the secret to; it must be the credential's own.
      if (connector !== undefined && connector !== c.connector) {
        req.log.warn({ orgId, credentialId: id, boundTo: c.connector, requestedFor: connector, runId }, "credential connector mismatch");
        mismatch = c.connector;
        return null;
      }
      const data = JSON.parse(await vault.decrypt({ ciphertext: c.ciphertext, iv: c.iv, tag: c.tag, keyId: c.keyId }, credentialAad(orgId, id))) as Record<string, string>;
      await writeAudit(tx, { orgId, action: "credentials.decrypt", targetType: "credential", targetId: id, ip: req.ip, data: { connector: c.connector, runId: runId ?? null, via: "internal" } });
      return { id: c.id, name: c.name, connector: c.connector, type: c.type, data };
    });
    if (scopeDenied !== null) {
      const bound: string = scopeDenied;
      await database.withOrg(orgId, async (tx) => {
        await appendTrail(tx, vault, orgId, [{ runId: runId ?? null, kind: "policy.denied", actor: "system", summary: `Refused to release a private ${bound} connection to a run started by someone else`, data: { reason: "connection_not_yours", credentialId: id, connector: bound } }]);
      }).catch((e) => req.log.warn({ err: e }, "trail write failed"));
      throw new AppError(403, "connection_not_yours", "This connection belongs to someone else");
    }
    if (mismatch !== null) {
      const boundTo: string = mismatch;
      await database.withOrg(orgId, async (tx) => {
        // Only attribute to a run of this org.
        const [r] = runId ? await tx.select({ id: runs.id }).from(runs).where(and(eq(runs.orgId, orgId), eq(runs.id, runId))).limit(1) : [];
        await appendTrail(tx, vault, orgId, [{
          runId: r?.id ?? null, kind: "policy.denied", actor: "system",
          summary: `Refused to release a ${boundTo} credential for use with ${connector}`,
          data: { reason: "credential_mismatch", credentialId: id, boundTo, requestedFor: connector ?? null },
        }]);
      }).catch((e) => req.log.warn({ err: e }, "trail write failed"));
      throw new AppError(403, "credential_connector_mismatch", `Credential is bound to connector "${boundTo}"`);
    }
    return result;
  });

  // ---- Memory (§14.5) ----
  app.post("/internal/memory/events", { config: { internal: true }, bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => idem(req, reply, async () => {
    const body = parse(InternalMemoryEvents, req.body);
    const runOrg = await orgOf("run", body.sessionId, body.orgId);
    const r = await database.withOrg(runOrg, async (tx) => {
      if (body.hireId) {
        const [h] = await tx.select({ id: hires.id }).from(hires).where(and(eq(hires.orgId, runOrg), eq(hires.id, body.hireId))).limit(1);
        if (!h) throw notFound("Hire");
      }
      return appendMemoryEvents(tx, runOrg, body);
    });
    reply.status(201);
    return r;
  }));

  app.get("/internal/memory/events", { config: { internal: true } }, async (req) => {
    const q = parse(z.object({ orgId: Uuid, sessionId: Uuid, after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(500).default(100) }), req.query, "query");
    await orgOf("run", q.sessionId, q.orgId);
    const rows = await database.withOrg(q.orgId, (tx) => tx.select().from(memoryEvents)
      .where(and(eq(memoryEvents.orgId, q.orgId), eq(memoryEvents.sessionId, q.sessionId), gt(memoryEvents.seq, q.after), sql`${memoryEvents.expiresAt} > now()`))
      .orderBy(asc(memoryEvents.seq)).limit(q.limit + 1));
    const more = rows.length > q.limit;
    const items = rows.slice(0, q.limit);
    return {
      events: items.map((e) => ({ id: e.id, seq: e.seq, role: e.role, content: e.content, tokenEstimate: e.tokenEstimate, hireId: e.hireId, createdAt: e.createdAt.toISOString() })),
      nextAfter: more ? items[items.length - 1]!.seq : null,
    };
  });

  app.post("/internal/memory/search", { config: { internal: true } }, async (req) => {
    const body = parse(InternalMemorySearch, req.body);
    if (body.includeSession) await orgOf("run", body.includeSession, body.orgId);
    const results = await database.withOrg(body.orgId, async (tx) => {
      await ensureOrg(tx, body.orgId);
      return searchMemory(tx, memDeps, body.orgId, {
        namespaces: body.namespaces, query: body.query, embedding: body.embedding, topK: body.topK, includeSession: body.includeSession,
      });
    });
    return { results };
  });

  app.post("/internal/memory/records", { config: { internal: true }, bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => idem(req, reply, async () => {
    const body = parse(InternalMemoryRecords, req.body);
    const hireNs = body.records.map((r) => (r.scope === "hire" ? r.scopeId : null)).find(Boolean) ?? null;
    const r = await database.withOrg(body.orgId, async (tx) => {
      await ensureOrg(tx, body.orgId);
      // Source runs must belong to this org.
      const runIds = [...new Set(body.records.map((x) => x.source.runId).filter((x): x is string => Boolean(x)))];
      if (runIds.length) {
        const found = await tx.select({ id: runs.id }).from(runs).where(and(eq(runs.orgId, body.orgId), inArray(runs.id, runIds)));
        if (found.length !== runIds.length) throw new AppError(400, "bad_request", "source.runId does not belong to this org");
      }
      const w = await writeMemoryRecords(tx, memDeps, body.orgId, body.records, { hireId: hireNs, via: "internal", ip: req.ip });
      if (w.rejected.length) {
        const reasons = [...new Set(w.rejected.map((x) => x.reason))];
        await appendTrail(tx, vault, body.orgId, [{
          runId: runIds[0] ?? null, kind: "policy.denied", actor: "system",
          summary: `Memory guard rejected ${w.rejected.length} of ${body.records.length} memor${body.records.length === 1 ? "y" : "ies"} (${reasons.slice(0, 3).join(", ")})`,
          data: { reason: "memory_rejected", rejected: w.rejected.slice(0, 50), reasons, namespaces: [...new Set(body.records.map((x) => x.namespace))] },
        }]);
      }
      return w;
    });
    return { written: r.written, merged: r.merged, superseded: r.superseded, rejected: r.rejected, ids: r.ids };
  }));

  // ---- Agent trail (§15.3) ----
  app.post("/internal/trail", { config: { internal: true }, bodyLimit: 32 * 1024 * 1024 }, async (req, reply) => idem(req, reply, async () => {
    const body = parse(InternalTrailInput, req.body);
    const r = await database.withOrg(body.orgId, async (tx) => {
      await ensureOrg(tx, body.orgId);
      return appendTrail(tx, vault, body.orgId, body.entries);
    });
    reply.status(201);
    return { written: r.written, firstSeq: r.firstSeq, lastSeq: r.lastSeq };
  }));
}
