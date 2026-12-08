import type { FastifyInstance } from "fastify";
import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { can, round2, Uuid } from "@kazini/shared";
import { auditLogs, hires, invoices, runs } from "../db/schema.js";
import { requireOrg } from "../lib/auth.js";
import { badRequest, parse } from "../lib/errors.js";
import { billingSummary } from "../lib/billing.js";
import { decodeCursor, keyset, keysetOrder, PageQuery } from "../lib/pagination.js";
import { budgetHours, invoiceOut, runOut } from "../lib/serialize.js";

const Range = z.object({ from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional() });
function range(q: z.infer<typeof Range>, defaultDays = 30) {
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - defaultDays * 86400_000);
  if (from >= to) throw badRequest("from must be before to");
  if (to.getTime() - from.getTime() > 400 * 86400_000) throw badRequest("Range too large (max 400 days)");
  return { from, to };
}

export async function billingRoutes(app: FastifyInstance) {
  const { database, config } = app.kz;

  app.get("/v1/billing/summary", { config: { permission: "billing.view" } }, async (req) => {
    const a = requireOrg(req);
    const { from, to } = range(parse(Range, req.query, "query"));
    return database.withOrg(a.orgId, (tx) => billingSummary(tx, config, a.orgId, from, to));
  });

  app.get("/v1/billing/invoices", { config: { permission: "billing.view" } }, async (req) => {
    const a = requireOrg(req);
    const rows = await database.withOrg(a.orgId, (tx) => tx.select().from(invoices).where(eq(invoices.orgId, a.orgId)).orderBy(desc(invoices.periodStart)).limit(120));
    return { items: rows.map(invoiceOut), nextCursor: null };
  });

  // Addition: (re)generate the draft invoice for a calendar month from usage events.
  app.post("/v1/billing/invoices/generate", { config: { permission: "org.manage", action: "billing.invoices.generate" } }, async (req, reply) => {
    const a = requireOrg(req);
    const { month } = parse(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }), req.body);
    const start = new Date(`${month}-01T00:00:00Z`);
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    const inv = await database.withOrg(a.orgId, async (tx) => {
      const s = await billingSummary(tx, config, a.orgId, start, end);
      const lines = s.byHire.map((h) => ({ kind: "agent_hours", hireId: h.hireId, description: `${h.displayName} (${h.templateName})`, hours: h.activeHours, amountKes: h.chargeKes }));
      const billedByHire = lines.reduce((x, l) => x + l.amountKes, 0);
      const other = round2(s.totals.chargeKes - billedByHire);
      if (other > 0) lines.push({ kind: "llm_usage", hireId: null as unknown as string, description: "Workflow LLM usage", hours: 0, amountKes: other });
      const [existing] = await tx.select().from(invoices).where(and(eq(invoices.orgId, a.orgId), eq(invoices.periodStart, start), eq(invoices.periodEnd, end))).limit(1);
      if (existing && existing.status !== "draft") throw badRequest("Invoice for that month is already issued");
      const [row] = await tx.insert(invoices).values({ orgId: a.orgId, periodStart: start, periodEnd: end, totalKes: s.totals.chargeKes, lines })
        .onConflictDoUpdate({ target: [invoices.orgId, invoices.periodStart, invoices.periodEnd], set: { totalKes: s.totals.chargeKes, lines } }).returning();
      return row!;
    });
    req.audit = { targetType: "invoice", targetId: inv.id, data: { month } };
    reply.status(201);
    return { invoice: invoiceOut(inv) };
  });

  app.get("/v1/audit", { config: { permission: "audit.view" } }, async (req) => {
    const a = requireOrg(req);
    const q = parse(PageQuery.merge(Range).extend({ actor: Uuid.optional(), action: z.string().max(120).optional() }), req.query, "query");
    const { from, to } = range(q, 90);
    return database.withOrg(a.orgId, async (tx) => {
      const cur = decodeCursor(q.cursor);
      const rows = await tx.select().from(auditLogs).where(and(
        eq(auditLogs.orgId, a.orgId), gte(auditLogs.at, from), lt(auditLogs.at, to),
        q.actor ? eq(auditLogs.actorUserId, q.actor) : undefined, q.action ? eq(auditLogs.action, q.action) : undefined,
        keyset(auditLogs.at, auditLogs.id, cur),
      )).orderBy(...keysetOrder(auditLogs.at, auditLogs.id)).limit(q.limit + 1);
      const more = rows.length > q.limit;
      const items = rows.slice(0, q.limit);
      const last = items[items.length - 1];
      return {
        items: items.map((r) => ({ id: r.id, actorUserId: r.actorUserId, actorHireId: r.actorHireId, action: r.action, targetType: r.targetType, targetId: r.targetId, ip: r.ip, data: r.data, at: r.at.toISOString() })),
        nextCursor: more && last ? Buffer.from(JSON.stringify({ t: last.at.toISOString(), id: last.id })).toString("base64url") : null,
      };
    });
  });

  app.get("/v1/dashboard", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => {
      const [c] = await tx.execute<Record<string, string>>(sql`
        select
          (select count(*) from hires where org_id = ${a.orgId} and status = 'active') active_hires,
          (select count(*) from divisions where org_id = ${a.orgId} and status = 'active') active_divisions,
          (select count(*) from workflows where org_id = ${a.orgId} and status = 'active') active_workflows,
          (select count(*) from approvals where org_id = ${a.orgId} and status = 'pending') pending_approvals,
          (select count(*) from runs where org_id = ${a.orgId} and status in ('queued','running','waiting_approval')) runs_in_progress,
          (select count(*) from runs where org_id = ${a.orgId} and created_at >= date_trunc('day', now())) runs_today,
          (select count(*) from runs where org_id = ${a.orgId} and created_at >= now() - interval '30 days') runs_30d,
          (select count(*) from runs where org_id = ${a.orgId} and created_at >= now() - interval '30 days' and status = 'succeeded') succeeded_30d,
          (select count(*) from runs where org_id = ${a.orgId} and created_at >= now() - interval '30 days' and status in ('succeeded','failed','budget_exhausted')) finished_30d,
          (select coalesce(sum(charge_kes),0) from usage_events where org_id = ${a.orgId} and at >= now() - interval '30 days') spend_30d,
          (select coalesce(sum(charge_kes),0) from usage_events where org_id = ${a.orgId} and at >= date_trunc('month', now())) spend_mtd,
          (select coalesce(sum(active_seconds),0) from usage_events where org_id = ${a.orgId} and at >= now() - interval '30 days') secs_30d,
          (select coalesce(sum(cost_usd),0) from usage_events where org_id = ${a.orgId} and at >= now() - interval '30 days') cost_30d,
          (select coalesce(sum(budget_cap_kes),0) from hires where org_id = ${a.orgId} and status <> 'released') budget_cap,
          (select coalesce(sum(spent_kes),0) from hires where org_id = ${a.orgId} and status <> 'released') budget_spent,
          (select count(*) from memory_records where org_id = ${a.orgId} and status = 'active') memories`);
      const recent = await tx.select().from(runs).where(eq(runs.orgId, a.orgId)).orderBy(desc(runs.createdAt)).limit(10);
      const top = await tx.select().from(hires).where(and(eq(hires.orgId, a.orgId), sql`${hires.status} <> 'released'`)).orderBy(desc(hires.activeSeconds)).limit(5);
      const n = (k: string) => Number(c?.[k] ?? 0);
      const hours30 = n("secs_30d") / 3600;
      const humanHours = hours30 * config.HUMAN_EFFORT_MULTIPLIER;
      const benefits = can(a.role, "benefits.view");

      // Usage view of the caller's own work (no money): every role sees this.
      const [mine] = await tx.execute<Record<string, string>>(sql`
        select
          (select count(*) from runs where org_id = ${a.orgId} and triggered_by = ${a.userId} and created_at >= now() - interval '30 days') runs_30d,
          (select coalesce(sum(active_seconds),0) from runs where org_id = ${a.orgId} and triggered_by = ${a.userId} and created_at >= now() - interval '30 days') secs_30d,
          (select count(*) from runs where org_id = ${a.orgId} and triggered_by = ${a.userId} and status in ('queued','running','waiting_approval')) in_progress,
          (select count(*) from hire_requests where org_id = ${a.orgId} and requested_by = ${a.userId} and status = 'pending') requests_pending`);
      const runStatus = await tx.execute<{ status: string; n: string }>(sql`
        select status, count(*) n from runs where org_id = ${a.orgId} and triggered_by = ${a.userId} and created_at >= now() - interval '30 days' group by status`);
      const taskStatus = await tx.execute<{ status: string; n: string }>(sql`
        select status, count(*) n from tasks where org_id = ${a.orgId} and created_by_user_id = ${a.userId} group by status`);
      const myRecent = await tx.select().from(runs).where(and(eq(runs.orgId, a.orgId), eq(runs.triggeredBy, a.userId))).orderBy(desc(runs.createdAt)).limit(10);
      const workWith = await tx.select().from(hires).where(and(eq(hires.orgId, a.orgId), sql`${hires.status} <> 'released'`, sql`(
        ${hires.hiredBy} = ${a.userId}
        or ${hires.id} in (select ref_id from runs where org_id = ${a.orgId} and kind = 'agent' and triggered_by = ${a.userId})
        or ${hires.divisionId} in (select ref_id from runs where org_id = ${a.orgId} and kind = 'division' and triggered_by = ${a.userId}))`))
        .orderBy(desc(hires.activeSeconds)).limit(12);
      const m = (k: string) => Number(mine?.[k] ?? 0);
      const usage = {
        myRuns30d: m("runs_30d"), myRunsInProgress: m("in_progress"), myAgentHours30d: round2(m("secs_30d") / 3600),
        myRunsByStatus: Object.fromEntries(runStatus.map((r) => [r.status, Number(r.n)])),
        myTasksByStatus: Object.fromEntries(taskStatus.map((r) => [r.status, Number(r.n)])),
        myPendingRequests: m("requests_pending"),
        myRecentRuns: myRecent.map(runOut),
        hires: workWith.map((h) => ({ id: h.id, displayName: h.displayName, status: h.status, templateId: h.templateId, divisionId: h.divisionId, activeHours: round2(Number(h.activeSeconds) / 3600), ...budgetHours(h) })),
      };
      return {
        view: benefits ? "benefits" : "usage",
        activeHires: n("active_hires"), activeDivisions: n("active_divisions"), activeWorkflows: n("active_workflows"),
        pendingApprovals: n("pending_approvals"), runsInProgress: n("runs_in_progress"), runsToday: n("runs_today"), runs30d: n("runs_30d"),
        successRate30d: n("finished_30d") ? round2((n("succeeded_30d") / n("finished_30d")) * 100) : null,
        agentHours30d: round2(hours30),
        activeMemories: n("memories"),
        recentRuns: recent.map(runOut),
        topHires: top.map((h) => ({ id: h.id, displayName: h.displayName, activeHours: round2(Number(h.activeSeconds) / 3600), status: h.status, ...(benefits ? { spentKes: Number(h.spentKes) } : {}) })),
        usage,
        ...(benefits ? {
          spend30dKes: round2(n("spend_30d")), spendMonthToDateKes: round2(n("spend_mtd")), tokenCost30dUsd: Number(n("cost_30d").toFixed(4)),
          hoursSaved30d: round2(humanHours - hours30),
          humanEquivalentKes30d: round2(humanHours * config.HUMAN_HOURLY_RATE_KES), savings30dKes: round2(humanHours * config.HUMAN_HOURLY_RATE_KES - n("spend_30d")),
          budget: { capKes: round2(n("budget_cap")), spentKes: round2(n("budget_spent")), remainingKes: round2(Math.max(0, n("budget_cap") - n("budget_spent"))) },
        } : {}),
      };
    });
  });
}
