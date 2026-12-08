import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { ApprovalStatus, can, CreateDivisionInput, DecideApprovalInput, RunKind, RunStatus, stripFinancial, TaskStatus, Uuid } from "@kazini/shared";
import { agentTemplates, approvals, divisions, hires, runEvents, runs, tasks } from "../db/schema.js";
import { requireOrg } from "../lib/auth.js";
import { conflict, forbidden, notFound, parse } from "../lib/errors.js";
import { decodeCursor, keyset, keysetOrder, PageQuery, toPage } from "../lib/pagination.js";
import { approvalOut, divisionOut, hireOut, runEventOut, runOut, taskOut } from "../lib/serialize.js";
import { createCustomDivision, createStaffedDivision } from "../lib/divisions.js";
import { runUsage } from "../lib/billing.js";
import { appendRunEvents, createRun, enqueueOrFail, remainingKes, resumeJobFor, TERMINAL_RUN } from "../lib/runs.js";
import { QUEUES } from "@kazini/shared";
import { appendTrail, type TrailInsert } from "../lib/trail.js";

const IdParam = z.object({ id: Uuid });

type TaskNode = ReturnType<typeof taskOut> & { children: TaskNode[] };
function taskTree(rows: ReturnType<typeof taskOut>[]): TaskNode[] {
  const map = new Map<string, TaskNode>(rows.map((t) => [t.id, { ...t, children: [] }]));
  const roots: TaskNode[] = [];
  for (const n of map.values()) {
    const p = n.parentTaskId ? map.get(n.parentTaskId) : undefined;
    if (p) p.children.push(n); else roots.push(n);
  }
  return roots;
}

export async function divisionAndRunRoutes(app: FastifyInstance) {
  const { database, enqueuer, vault } = app.kz;

  // ---- Divisions ----
  app.post("/v1/divisions", { config: { permission: "divisions.create", action: "divisions.create" } }, async (req, reply) => {
    const a = requireOrg(req);
    const body = parse(CreateDivisionInput, req.body);
    const d = await database.withOrg(a.orgId, (tx) => createStaffedDivision(tx, {
      orgId: a.orgId, userId: a.userId, templateId: body.templateId, structure: body.structure, name: body.name, goal: body.goal, budgetCapKes: body.budgetCapKes,
    }));
    req.audit = { targetType: "division", targetId: d.id, data: { members: d.structure.roles.length } };
    reply.status(201);
    return { division: divisionOut(d) };
  });

  // A division built by hand: a lead and specialists, each an existing hire or a new one (hours budget, default 20).
  const Member = z.union([
    z.object({ hireId: Uuid, responsibilities: z.string().max(2000).optional() }).strict(),
    z.object({ templateId: Uuid, displayName: z.string().trim().min(1).max(80).optional(), hours: z.number().min(1).max(2000).optional(), responsibilities: z.string().max(2000).optional() }).strict(),
  ]);
  app.post("/v1/divisions/custom", { config: { permission: "divisions.create", action: "divisions.create" } }, async (req, reply) => {
    const a = requireOrg(req);
    const body = parse(z.object({ name: z.string().trim().min(1).max(100), goal: z.string().trim().min(1).max(10_000), lead: Member, specialists: z.array(Member).min(1).max(20) }).strict(), req.body);
    if ([body.lead, ...body.specialists].some((m) => "templateId" in m) && !can(a.role, "hires.create")) throw forbidden("Hiring new agents needs the hires.create permission");
    const d = await database.withOrg(a.orgId, (tx) => createCustomDivision(tx, { orgId: a.orgId, userId: a.userId, name: body.name, goal: body.goal, lead: body.lead, specialists: body.specialists }));
    req.audit = { targetType: "division", targetId: d.id, data: { members: d.structure.roles.length, custom: true } };
    reply.status(201);
    return { division: divisionOut(d) };
  });

  app.get("/v1/divisions", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const q = parse(PageQuery.extend({ status: z.enum(["active", "paused", "completed", "disbanded"]).optional() }), req.query, "query");
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select().from(divisions)
        .where(and(eq(divisions.orgId, a.orgId), q.status ? eq(divisions.status, q.status) : undefined, keyset(divisions.createdAt, divisions.id, decodeCursor(q.cursor))))
        .orderBy(...keysetOrder(divisions.createdAt, divisions.id)).limit(q.limit + 1);
      return toPage(rows, q.limit, (d) => ({ ...divisionOut(d), memberCount: d.structure.roles.length }));
    });
  });

  app.get("/v1/divisions/:id", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const [d] = await tx.select().from(divisions).where(and(eq(divisions.orgId, a.orgId), eq(divisions.id, id))).limit(1);
      if (!d) throw notFound("Division");
      const hireIds = d.structure.roles.map((r) => r.hireId).filter((x): x is string => Boolean(x));
      const members = hireIds.length
        ? await tx.select({ h: hires, t: { name: agentTemplates.name, title: agentTemplates.title, avatar: agentTemplates.avatar, category: agentTemplates.category, harness: agentTemplates.harness } })
          .from(hires).innerJoin(agentTemplates, eq(agentTemplates.id, hires.templateId)).where(and(eq(hires.orgId, a.orgId), inArray(hires.id, hireIds)))
        : [];
      const byHire = new Map(members.map((m) => [m.h.id, hireOut(m.h, m.t)]));
      const orgChart = d.structure.roles.map((r) => ({ ...r, hire: r.hireId ? byHire.get(r.hireId) ?? null : null }));
      const taskRows = await tx.select().from(tasks).where(and(eq(tasks.orgId, a.orgId), eq(tasks.divisionId, id))).orderBy(asc(tasks.createdAt)).limit(500);
      const runRows = await tx.select().from(runs)
        .where(and(eq(runs.orgId, a.orgId), sql`(${runs.kind} = 'division' and ${runs.refId} = ${id}) or (${runs.kind} = 'agent' and ${runs.refId} in (select id from hires where org_id = ${a.orgId} and division_id = ${id}))`))
        .orderBy(desc(runs.createdAt)).limit(30);
      return {
        division: divisionOut(d),
        orgChart,
        tasks: taskTree(taskRows.map(taskOut)),
        runs: runRows.map(runOut),
        spend: {
          capKes: Number(d.budgetCapKes), spentKes: Number(d.spentKes), remainingKes: remainingKes(d.budgetCapKes, d.spentKes),
          byMember: [...byHire.values()].map((h) => ({ hireId: h.id, displayName: h.displayName, spentKes: h.spentKes, activeHours: h.activeHours, budgetCapKes: h.budgetCapKes })),
        },
        // Usage view (no money): visible to every role.
        usage: {
          activeHours: Math.round([...byHire.values()].reduce((s, h) => s + h.activeHours, 0) * 100) / 100,
          budgetUsedPct: divisionOut(d).budgetUsedPct,
          byMember: [...byHire.values()].map((h) => ({ hireId: h.id, displayName: h.displayName, activeHours: h.activeHours, budgetHours: h.budgetHours, budgetHoursRemaining: h.budgetHoursRemaining, budgetUsedPct: h.budgetUsedPct })),
        },
      };
    });
  });

  app.post("/v1/divisions/:id/run", { config: { permission: "divisions.run", action: "divisions.run" } }, async (req, reply) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(z.object({ goal: z.string().trim().min(1).max(10_000).optional() }), req.body ?? {});
    const created = await database.withOrg(a.orgId, (tx) => createRun(tx, {
      orgId: a.orgId, kind: "division", refId: id, input: body.goal ? { goal: body.goal } : {}, triggeredBy: a.userId,
    }));
    await enqueueOrFail(database, enqueuer, a.orgId, created.runId, created.job);
    req.audit = { targetType: "run", targetId: created.runId, data: { divisionId: id } };
    reply.status(201);
    return { runId: created.runId, taskId: created.taskId, status: "queued" };
  });

  app.patch("/v1/divisions/:id", { config: { permission: "divisions.create", action: "divisions.update" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(z.object({
      name: z.string().trim().min(1).max(100).optional(), goal: z.string().trim().min(1).max(10_000).optional(),
      status: z.enum(["active", "paused", "completed"]).optional(), budgetCapKes: z.number().positive().max(50_000_000).optional(),
    }).strict(), req.body);
    return database.withOrg(a.orgId, async (tx) => {
      const [d] = await tx.select().from(divisions).where(and(eq(divisions.orgId, a.orgId), eq(divisions.id, id))).limit(1);
      if (!d) throw notFound("Division");
      if (d.status === "disbanded") throw conflict("Division has been disbanded", "division_disbanded");
      const [row] = await tx.update(divisions).set(body).where(and(eq(divisions.orgId, a.orgId), eq(divisions.id, id))).returning();
      req.audit = { targetType: "division", targetId: id, data: { fields: Object.keys(body) } };
      return { division: divisionOut(row!) };
    });
  });

  app.post("/v1/divisions/:id/disband", { config: { permission: "divisions.create", action: "divisions.disband" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const [row] = await tx.update(divisions).set({ status: "disbanded" }).where(and(eq(divisions.orgId, a.orgId), eq(divisions.id, id))).returning();
      if (!row) throw notFound("Division");
      await tx.update(hires).set({ status: "released" }).where(and(eq(hires.orgId, a.orgId), eq(hires.divisionId, id)));
      req.audit = { targetType: "division", targetId: id };
      return { division: divisionOut(row) };
    });
  });

  // ---- Tasks ----
  app.get("/v1/tasks", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const q = parse(PageQuery.extend({ divisionId: Uuid.optional(), hireId: Uuid.optional(), status: TaskStatus.optional() }), req.query, "query");
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select().from(tasks).where(and(
        eq(tasks.orgId, a.orgId), q.divisionId ? eq(tasks.divisionId, q.divisionId) : undefined, q.hireId ? eq(tasks.hireId, q.hireId) : undefined,
        q.status ? eq(tasks.status, q.status) : undefined, keyset(tasks.createdAt, tasks.id, decodeCursor(q.cursor)),
      )).orderBy(...keysetOrder(tasks.createdAt, tasks.id)).limit(q.limit + 1);
      return toPage(rows, q.limit, taskOut);
    });
  });

  // ---- Runs ----
  app.get("/v1/runs", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const q = parse(PageQuery.extend({ kind: RunKind.optional(), status: RunStatus.optional(), refId: Uuid.optional() }), req.query, "query");
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select().from(runs).where(and(
        eq(runs.orgId, a.orgId), q.kind ? eq(runs.kind, q.kind) : undefined, q.status ? eq(runs.status, q.status) : undefined,
        q.refId ? eq(runs.refId, q.refId) : undefined, keyset(runs.createdAt, runs.id, decodeCursor(q.cursor)),
      )).orderBy(...keysetOrder(runs.createdAt, runs.id)).limit(q.limit + 1);
      return toPage(rows, q.limit, runOut);
    });
  });

  app.get("/v1/runs/:id", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const [r] = await tx.select().from(runs).where(and(eq(runs.orgId, a.orgId), eq(runs.id, id))).limit(1);
      if (!r) throw notFound("Run");
      const events = await tx.select().from(runEvents).where(and(eq(runEvents.orgId, a.orgId), eq(runEvents.runId, id))).orderBy(asc(runEvents.seq)).limit(2000);
      const children = await tx.select().from(runs).where(and(eq(runs.orgId, a.orgId), eq(runs.parentRunId, id))).orderBy(asc(runs.createdAt)).limit(200);
      const [task] = r.taskId ? await tx.select().from(tasks).where(and(eq(tasks.orgId, a.orgId), eq(tasks.id, r.taskId))).limit(1) : [];
      const pending = await tx.select().from(approvals).where(and(eq(approvals.orgId, a.orgId), eq(approvals.runId, id))).orderBy(desc(approvals.createdAt));
      // Which execution backend ran this (agent runs: the hire's template harness).
      const [hh] = r.kind === "agent" && r.refId ? await tx.select({ harness: sql<string>`coalesce(${hires.harness}, ${agentTemplates.harness})` }).from(hires).innerJoin(agentTemplates, eq(agentTemplates.id, hires.templateId)).where(and(eq(hires.orgId, a.orgId), eq(hires.id, r.refId))).limit(1) : [];
      return { run: runOut(r), harness: hh?.harness ?? "native", task: task ? taskOut(task) : null, events: events.map(runEventOut), children: children.map(runOut), approvals: pending.map(approvalOut), usage: await runUsage(tx, a.orgId, id) };
    });
  });

  // Server-sent events: streams run_events after `?after=seq` (or Last-Event-ID). Polls every 1s,
  // closes on client disconnect, and ends shortly after the run reaches a terminal status.
  app.get("/v1/runs/:id/stream", { config: { permission: "read" } }, async (req, reply) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const q = parse(z.object({ after: z.coerce.number().int().min(0).optional() }), req.query, "query");
    const lastId = Number(req.headers["last-event-id"]);
    let after = q.after ?? (Number.isFinite(lastId) ? lastId : 0);
    const [exists] = await database.withOrg(a.orgId, (tx) => tx.select({ id: runs.id }).from(runs).where(and(eq(runs.orgId, a.orgId), eq(runs.id, id))).limit(1));
    if (!exists) throw notFound("Run");

    const seeMoney = can(a.role, "benefits.view");
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive",
      "x-accel-buffering": "no",
      ...(req.headers.origin === app.kz.config.WEB_ORIGIN ? { "access-control-allow-origin": app.kz.config.WEB_ORIGIN, "access-control-allow-credentials": "true" } : {}),
    });
    res.write("retry: 3000\n\n");
    let closed = false;
    let terminalPolls = 0;
    const close = () => { if (!closed) { closed = true; clearInterval(timer); clearInterval(ping); res.end(); } };
    req.raw.on("close", close);
    const poll = async () => {
      if (closed) return;
      try {
        const { evs, status } = await database.withOrg(a.orgId, async (tx) => {
          const evs = await tx.select().from(runEvents).where(and(eq(runEvents.orgId, a.orgId), eq(runEvents.runId, id), gt(runEvents.seq, after)))
            .orderBy(asc(runEvents.seq)).limit(500);
          const [r] = await tx.select({ status: runs.status, output: runs.output, error: runs.error }).from(runs).where(and(eq(runs.orgId, a.orgId), eq(runs.id, id))).limit(1);
          return { evs, status: r };
        });
        if (closed) return;
        for (const e of evs) {
          res.write(`id: ${e.seq}\nevent: run_event\ndata: ${JSON.stringify(seeMoney ? runEventOut(e) : stripFinancial(runEventOut(e)))}\n\n`);
          after = e.seq;
        }
        if (!status) { close(); return; }
        res.write(`event: status\ndata: ${JSON.stringify({ status: status.status })}\n\n`);
        if (TERMINAL_RUN.has(status.status) && evs.length === 0 && ++terminalPolls >= 2) {
          res.write(`event: end\ndata: ${JSON.stringify({ status: status.status, error: status.error })}\n\n`);
          close();
        }
      } catch (err) {
        req.log.warn({ err }, "sse poll failed");
        close();
      }
    };
    const timer = setInterval(() => void poll(), 1000);
    const ping = setInterval(() => { if (!closed) res.write(": ping\n\n"); }, 15_000);
    void poll();
  });

  app.post("/v1/runs/:id/cancel", { config: { permission: "workflows.run", action: "runs.cancel" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const result = await database.withOrg(a.orgId, async (tx) => {
      const [r] = await tx.select().from(runs).where(and(eq(runs.orgId, a.orgId), eq(runs.id, id))).for("update").limit(1);
      if (!r) throw notFound("Run");
      if (TERMINAL_RUN.has(r.status)) throw conflict(`Run already ${r.status}`, "run_finished");
      // Cancel the run and its descendants.
      const ids = await tx.execute<{ id: string; kind: string; task_id: string | null }>(sql`
        with recursive t as (select id, kind, task_id from runs where org_id = ${a.orgId} and id = ${id}
          union all select r.id, r.kind, r.task_id from runs r join t on r.parent_run_id = t.id where r.org_id = ${a.orgId})
        select * from t`);
      const runIds = ids.map((x) => x.id);
      const cancelled = await tx.update(runs).set({ status: "cancelled", finishedAt: new Date(), error: "Cancelled by user" })
        .where(and(eq(runs.orgId, a.orgId), inArray(runs.id, runIds), sql`${runs.status} not in ('succeeded','failed','cancelled','budget_exhausted')`))
        .returning({ id: runs.id, kind: runs.kind, activeSeconds: runs.activeSeconds, costUsd: runs.costUsd, chargeKes: runs.chargeKes });
      const taskIds = ids.map((x) => x.task_id).filter((x): x is string => Boolean(x));
      if (taskIds.length) await tx.update(tasks).set({ status: "cancelled" }).where(and(eq(tasks.orgId, a.orgId), inArray(tasks.id, taskIds), sql`${tasks.status} not in ('done','failed')`));
      await tx.update(approvals).set({ status: "expired" }).where(and(eq(approvals.orgId, a.orgId), inArray(approvals.runId, runIds), eq(approvals.status, "pending")));
      await appendRunEvents(tx, a.orgId, id, [{ type: "log", data: { message: "Run cancelled by user", userId: a.userId } }]);
      await appendTrail(tx, vault, a.orgId, cancelled.map((c) => ({
        runId: c.id, kind: "run.finished", actor: "human",
        summary: c.id === id ? `${a.name || "A user"} cancelled this ${c.kind} run` : `Cancelled with parent run by ${a.name || "a user"}`,
        data: {
          status: "cancelled", reason: "cancelled", cancelledBy: a.userId, cascadedFrom: c.id === id ? null : id,
          totals: { activeSeconds: Number(c.activeSeconds), costUsd: Number(c.costUsd), chargeKes: Number(c.chargeKes) },
        },
      })));
      return ids;
    });
    for (const r of result) {
      const queue = r.kind === "agent" ? QUEUES.agentTask : r.kind === "division" ? QUEUES.divisionRun : QUEUES.workflowRun;
      await enqueuer.remove(queue, r.id);
    }
    req.audit = { targetType: "run", targetId: id, data: { cancelled: result.length } };
    return { ok: true, cancelled: result.length };
  });

  // ---- Approvals ----
  app.get("/v1/approvals", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const q = parse(PageQuery.extend({ status: ApprovalStatus.default("pending") }), req.query, "query");
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select({ ap: approvals, hireName: hires.displayName, runKind: runs.kind, runRef: runs.refId })
        .from(approvals).leftJoin(hires, eq(hires.id, approvals.requestedByHireId)).innerJoin(runs, eq(runs.id, approvals.runId))
        .where(and(eq(approvals.orgId, a.orgId), eq(approvals.status, q.status), keyset(approvals.createdAt, approvals.id, decodeCursor(q.cursor))))
        .orderBy(...keysetOrder(approvals.createdAt, approvals.id)).limit(q.limit + 1);
      return toPage(rows.map((r) => ({ ...r, id: r.ap.id, createdAt: r.ap.createdAt })), q.limit, (r) => ({
        ...approvalOut(r.ap), hireDisplayName: r.hireName, run: { kind: r.runKind, refId: r.runRef },
      }));
    });
  });

  app.post("/v1/approvals/:id/decide", { config: { permission: "approvals.decide", action: "approvals.decide" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(DecideApprovalInput, req.body);
    const { approval, job } = await database.withOrg(a.orgId, async (tx) => {
      const [ap] = await tx.select().from(approvals).where(and(eq(approvals.orgId, a.orgId), eq(approvals.id, id))).for("update").limit(1);
      if (!ap) throw notFound("Approval");
      if (ap.status !== "pending") throw conflict(`Approval already ${ap.status}`, "approval_decided");
      // Agents cannot approve their own actions, and a human cannot approve a request they triggered as a hire (n/a);
      // decisions are always by a human with approvals.decide.
      if (!a.userId) throw forbidden();
      const status = body.decision === "approve" ? "approved" : "rejected";
      const [row] = await tx.update(approvals).set({ status, decidedBy: a.userId, decidedAt: new Date(), comment: body.comment ?? null })
        .where(and(eq(approvals.orgId, a.orgId), eq(approvals.id, id))).returning();
      await appendRunEvents(tx, a.orgId, ap.runId, [{ type: "approval_resolved", data: { approvalId: id, status, decidedBy: a.userId, comment: body.comment ?? null } }]);
      const act = (ap.action ?? {}) as { connector?: string; action?: string; input?: { question?: unknown } };
      const who = a.name || "A reviewer";
      const isAsk = act.connector === "kazini" && act.action === "ask_human";
      const target = isAsk ? "the agent's question" : act.connector === "workflow" ? "a workflow approval step" : `${act.connector}.${act.action}`;
      const entries: TrailInsert[] = [{
        runId: ap.runId, kind: "approval.decided", actor: "human",
        summary: `${who} ${status} ${target}${body.comment ? ` — "${body.comment.slice(0, 160)}"` : ""}`,
        data: { approvalId: id, decision: status, decidedBy: a.userId, connector: act.connector ?? null, action: act.action ?? null, comment: body.comment ?? null },
      }];
      if (isAsk) {
        entries.push({
          runId: ap.runId, kind: "ask.answered", actor: "human",
          summary: body.comment ? `${who} answered: "${body.comment.slice(0, 200)}"` : `${who} ${status} the question without an answer`,
          data: { approvalId: id, answeredBy: a.userId, decision: status, question: typeof act.input?.question === "string" ? act.input.question.slice(0, 2000) : null, answer: body.comment ?? null },
        });
      }
      await appendTrail(tx, vault, a.orgId, entries);
      const job = await resumeJobFor(tx, a.orgId, ap.runId);
      if (job) await tx.update(runs).set({ status: "queued" }).where(and(eq(runs.orgId, a.orgId), eq(runs.id, ap.runId), eq(runs.status, "waiting_approval")));
      return { approval: row!, job };
    });
    if (job) await enqueueOrFail(database, enqueuer, a.orgId, approval.runId, job);
    req.audit = { targetType: "approval", targetId: id, data: { decision: body.decision } };
    return { approval: approvalOut(approval), resumed: Boolean(job) };
  });
}
