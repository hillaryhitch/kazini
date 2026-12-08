import { and, eq, sql } from "drizzle-orm";
import { chargeKes, round2, tokenCostUsd, usdToKes, type PricingConfig, type UsageReport } from "@kazini/shared";
import type { Tx } from "../db/client.js";
import { divisions, hires, orgs, runs, usageEvents } from "../db/schema.js";
import type { AppConfig } from "../config.js";
import { badRequest, notFound } from "./errors.js";
import { remainingKes } from "./runs.js";

/**
 * Meter one LLM call (§4): token cost recorded for margin; the charge is active time at the hire's
 * locked hourly rate plus org markup. Usage without a hire (e.g. workflow-level LLM nodes) is charged
 * at token cost in KES plus markup. Updates hire, division and run totals atomically.
 */
export async function recordUsage(tx: Tx, pricing: PricingConfig, u: UsageReport) {
  const [org] = await tx.select({ markupPct: orgs.markupPct }).from(orgs).where(eq(orgs.id, u.orgId)).limit(1);
  if (!org) throw notFound("Org");
  const [run] = await tx.select({ id: runs.id }).from(runs).where(and(eq(runs.orgId, u.orgId), eq(runs.id, u.runId))).limit(1);
  if (!run) throw notFound("Run");
  const markup = Number(org.markupPct);
  const costUsd = tokenCostUsd(u.inputTokens, u.outputTokens, pricing);

  let hire: typeof hires.$inferSelect | undefined;
  if (u.hireId) {
    [hire] = await tx.select().from(hires).where(and(eq(hires.orgId, u.orgId), eq(hires.id, u.hireId))).for("update").limit(1);
    if (!hire) throw notFound("Hire");
  }
  const divisionId = u.divisionId ?? hire?.divisionId ?? null;
  let division: typeof divisions.$inferSelect | undefined;
  if (divisionId) {
    [division] = await tx.select().from(divisions).where(and(eq(divisions.orgId, u.orgId), eq(divisions.id, divisionId))).for("update").limit(1);
    if (!division) throw badRequest("Unknown division");
  }

  const charge = hire
    ? chargeKes(u.activeSeconds, Number(hire.hourlyRateKes), markup)
    : round2(usdToKes(costUsd, pricing) * (1 + markup / 100));

  await tx.insert(usageEvents).values({
    orgId: u.orgId, runId: u.runId, hireId: hire?.id ?? null, divisionId: division?.id ?? null, model: u.model,
    inputTokens: u.inputTokens, outputTokens: u.outputTokens, costUsd, activeSeconds: u.activeSeconds, chargeKes: charge,
  });

  let hireRemaining = Number.POSITIVE_INFINITY;
  if (hire) {
    const [h] = await tx.update(hires).set({
      spentKes: sql`${hires.spentKes} + ${charge}`, activeSeconds: sql`${hires.activeSeconds} + ${u.activeSeconds}`,
    }).where(and(eq(hires.orgId, u.orgId), eq(hires.id, hire.id))).returning({ cap: hires.budgetCapKes, spent: hires.spentKes });
    hireRemaining = remainingKes(h!.cap, h!.spent);
  }
  let divRemaining = Number.POSITIVE_INFINITY;
  if (division) {
    const [d] = await tx.update(divisions).set({ spentKes: sql`${divisions.spentKes} + ${charge}` })
      .where(and(eq(divisions.orgId, u.orgId), eq(divisions.id, division.id))).returning({ cap: divisions.budgetCapKes, spent: divisions.spentKes });
    divRemaining = remainingKes(d!.cap, d!.spent);
  }
  await tx.update(runs).set({
    costUsd: sql`${runs.costUsd} + ${costUsd}`, chargeKes: sql`${runs.chargeKes} + ${charge}`,
    activeSeconds: sql`${runs.activeSeconds} + ${u.activeSeconds}`,
  }).where(and(eq(runs.orgId, u.orgId), eq(runs.id, u.runId)));

  const remaining = Math.min(hireRemaining, divRemaining);
  const before = Math.min(
    hire ? remainingKes(hire.budgetCapKes, hire.spentKes) : Number.POSITIVE_INFINITY,
    division ? remainingKes(division.budgetCapKes, division.spentKes) : Number.POSITIVE_INFINITY,
  );
  return {
    /** True when this call used up the last of the hire/division budget (not serialised in the response). */
    exhaustedNow: Number.isFinite(remaining) && remaining <= 0 && before > 0,
    costUsd: Math.round(costUsd * 1e6) / 1e6,
    chargeKes: charge,
    // No hire and no division: workflow-level usage has no cap of its own.
    budgetRemainingKes: Number.isFinite(remaining) ? remaining : 1e12,
  };
}

/**
 * Usage of one run and every run below it (division members, workflow agent nodes), grouped by agent:
 * each agent's own active minutes at its own rate, and the total. Money fields are financial keys, so
 * non-admins receive the minutes only.
 */
export async function runUsage(tx: Tx, orgId: string, runId: string) {
  const rows = await tx.execute<{ hire_id: string | null; display_name: string | null; title: string | null; rate: string | null; secs: string; charge: string; calls: string }>(sql`
    with recursive tree as (
      select id from runs where org_id = ${orgId} and id = ${runId}
      union all select r.id from runs r join tree t on r.parent_run_id = t.id where r.org_id = ${orgId}
    )
    select u.hire_id, h.display_name, t.title, h.hourly_rate_kes rate, sum(u.active_seconds) secs, sum(u.charge_kes) charge, count(*) calls
    from usage_events u join tree on tree.id = u.run_id
      left join hires h on h.id = u.hire_id left join agent_templates t on t.id = h.template_id
    where u.org_id = ${orgId}
    group by u.hire_id, h.display_name, t.title, h.hourly_rate_kes order by sum(u.charge_kes) desc, h.display_name`);
  const byAgent = rows.map((r) => ({
    hireId: r.hire_id, displayName: r.display_name ?? "Platform (no agent)", role: r.title ?? null,
    activeSeconds: round2(Number(r.secs)), activeMinutes: round2(Number(r.secs) / 60), calls: Number(r.calls),
    hourlyRateKes: r.rate === null ? null : Number(r.rate), chargeKes: round2(Number(r.charge)),
  }));
  const secs = byAgent.reduce((s, a) => s + a.activeSeconds, 0);
  return { byAgent, totalActiveSeconds: round2(secs), totalActiveMinutes: round2(secs / 60), totalChargeKes: round2(byAgent.reduce((s, a) => s + a.chargeKes, 0)) };
}

/** Cost aggregates for a period. */
export async function billingSummary(tx: Tx, config: AppConfig, orgId: string, from: Date, to: Date) {
  const usdKes = config.USD_KES_RATE;
  const rate = config.HUMAN_HOURLY_RATE_KES;
  const mult = config.HUMAN_EFFORT_MULTIPLIER;

  const [tot] = await tx.execute<{ charge: string; cost: string; secs: string; calls: string; runs: string; inp: string; outp: string }>(sql`
    select coalesce(sum(charge_kes),0) charge, coalesce(sum(cost_usd),0) cost, coalesce(sum(active_seconds),0) secs,
      count(*) calls, count(distinct run_id) runs, coalesce(sum(input_tokens),0) inp, coalesce(sum(output_tokens),0) outp
    from usage_events where org_id = ${orgId} and at >= ${from.toISOString()}::timestamptz and at < ${to.toISOString()}::timestamptz`);

  const byHire = await tx.execute<{ hire_id: string; display_name: string; template_name: string; charge: string; cost: string; secs: string; runs: string }>(sql`
    select u.hire_id, h.display_name, t.name template_name, sum(u.charge_kes) charge, sum(u.cost_usd) cost,
      sum(u.active_seconds) secs, count(distinct u.run_id) runs
    from usage_events u join hires h on h.id = u.hire_id join agent_templates t on t.id = h.template_id
    where u.org_id = ${orgId} and u.at >= ${from.toISOString()}::timestamptz and u.at < ${to.toISOString()}::timestamptz
    group by u.hire_id, h.display_name, t.name order by charge desc`);

  const byDivision = await tx.execute<{ division_id: string; name: string; charge: string; cost: string; secs: string; runs: string }>(sql`
    select u.division_id, d.name, sum(u.charge_kes) charge, sum(u.cost_usd) cost, sum(u.active_seconds) secs, count(distinct u.run_id) runs
    from usage_events u join divisions d on d.id = u.division_id
    where u.org_id = ${orgId} and u.at >= ${from.toISOString()}::timestamptz and u.at < ${to.toISOString()}::timestamptz
    group by u.division_id, d.name order by charge desc`);

  // Attribute usage to the root workflow of each run (child runs of ai.agent/ai.division nodes included).
  const byWorkflow = await tx.execute<{ workflow_id: string; name: string | null; charge: string; cost: string; secs: string; runs: string }>(sql`
    with recursive chain as (
      select r.id run_id, r.id cur_id, r.kind, r.ref_id, r.parent_run_id, 0 depth from runs r where r.org_id = ${orgId}
      union all
      select c.run_id, p.id, p.kind, p.ref_id, p.parent_run_id, c.depth + 1
      from chain c join runs p on p.id = c.parent_run_id and p.org_id = ${orgId} where c.depth < 8
    ), wf as (
      select distinct on (run_id) run_id, ref_id workflow_id from chain where kind = 'workflow' order by run_id, depth
    )
    select wf.workflow_id, w.name, sum(u.charge_kes) charge, sum(u.cost_usd) cost, sum(u.active_seconds) secs, count(distinct u.run_id) runs
    from usage_events u join wf on wf.run_id = u.run_id left join workflows w on w.id = wf.workflow_id
    where u.org_id = ${orgId} and u.at >= ${from.toISOString()}::timestamptz and u.at < ${to.toISOString()}::timestamptz
    group by wf.workflow_id, w.name order by charge desc`);

  const divisionMembers = await tx.execute<{ division_id: string; hire_id: string; display_name: string; rate: string; charge: string; secs: string }>(sql`
    select u.division_id, u.hire_id, h.display_name, h.hourly_rate_kes rate, sum(u.charge_kes) charge, sum(u.active_seconds) secs
    from usage_events u join hires h on h.id = u.hire_id
    where u.org_id = ${orgId} and u.division_id is not null and u.at >= ${from.toISOString()}::timestamptz and u.at < ${to.toISOString()}::timestamptz
    group by u.division_id, u.hire_id, h.display_name, h.hourly_rate_kes order by charge desc`);

  const daily = await tx.execute<{ day: string; charge: string; cost: string; secs: string }>(sql`
    select to_char(date_trunc('day', at), 'YYYY-MM-DD') as day, sum(charge_kes) charge, sum(cost_usd) cost, sum(active_seconds) secs
    from usage_events where org_id = ${orgId} and at >= ${from.toISOString()}::timestamptz and at < ${to.toISOString()}::timestamptz group by 1 order by 1`);

  const hours = (s: string | number) => round2(Number(s) / 3600);
  const human = (secs: string | number) => {
    const humanHours = (Number(secs) / 3600) * mult;
    return { humanEquivalentHours: round2(humanHours), humanEquivalentKes: round2(humanHours * rate) };
  };
  const t = tot!;
  const h = human(t.secs);
  const charge = round2(Number(t.charge));
  const costUsd = Math.round(Number(t.cost) * 1e6) / 1e6;
  return {
    period: { from: from.toISOString(), to: to.toISOString() },
    currency: "KES",
    assumptions: { humanHourlyRateKes: rate, humanEffortMultiplier: mult, usdKesRate: usdKes },
    totals: {
      chargeKes: charge,
      tokenCostUsd: costUsd,
      tokenCostKes: round2(costUsd * usdKes),
      marginKes: round2(charge - costUsd * usdKes),
      activeHours: hours(t.secs),
      llmCalls: Number(t.calls),
      runs: Number(t.runs),
      inputTokens: Number(t.inp),
      outputTokens: Number(t.outp),
      ...h,
      hoursSaved: round2(h.humanEquivalentHours - Number(t.secs) / 3600),
      savingsKes: round2(h.humanEquivalentKes - charge),
    },
    byHire: byHire.map((r) => ({
      hireId: r.hire_id, displayName: r.display_name, templateName: r.template_name, chargeKes: round2(Number(r.charge)),
      tokenCostUsd: Number(Number(r.cost).toFixed(6)), activeHours: hours(r.secs), activeMinutes: round2(Number(r.secs) / 60), runs: Number(r.runs), ...human(r.secs),
    })),
    byDivision: byDivision.map((r) => ({
      divisionId: r.division_id, name: r.name, chargeKes: round2(Number(r.charge)), tokenCostUsd: Number(Number(r.cost).toFixed(6)),
      activeHours: hours(r.secs), activeMinutes: round2(Number(r.secs) / 60), runs: Number(r.runs), ...human(r.secs),
      // Each member billed for its own minutes at its own rate.
      members: divisionMembers.filter((m) => m.division_id === r.division_id).map((m) => ({
        hireId: m.hire_id, displayName: m.display_name, hourlyRateKes: Number(m.rate), chargeKes: round2(Number(m.charge)), activeMinutes: round2(Number(m.secs) / 60),
      })),
    })),
    byWorkflow: byWorkflow.map((r) => ({
      workflowId: r.workflow_id, name: r.name ?? "Deleted workflow", chargeKes: round2(Number(r.charge)),
      tokenCostUsd: Number(Number(r.cost).toFixed(6)), activeHours: hours(r.secs), runs: Number(r.runs), ...human(r.secs),
    })),
    daily: daily.map((r) => ({ date: r.day, chargeKes: round2(Number(r.charge)), tokenCostUsd: Number(Number(r.cost).toFixed(6)), activeHours: hours(r.secs) })),
  };
}
