/**
 * In-process scheduler (runs in every api replica; Redis SET NX makes each slot fire exactly once):
 *  - schedule triggers of active workflows (config.cron with optional config.timezone, or config.intervalMinutes)
 *  - hourly memory purge (§14.4 retention)
 */
import { CronExpressionParser } from "cron-parser";
import { Redis } from "ioredis";
import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { AppServices } from "./context.js";
import { orgsWithDesktopWaits, resolveDesktopWaits } from "./desktop-runs.js";
import { createRun, dispatch } from "./runs.js";
import { purgeTrailForOrg } from "./trail.js";

/** Retention purge of the agent trail (§15.2): removes expired prefixes and leaves a trail.purged checkpoint. */
export async function purgeTrail(s: AppServices): Promise<{ orgs: number; entriesPurged: number }> {
  const orgsToPurge = await s.database.db.execute<{ org_id: string }>(sql`select org_id from kz_trail_purge_candidates()`);
  let entriesPurged = 0;
  for (const o of orgsToPurge) entriesPurged += await s.database.withOrg(o.org_id, (tx) => purgeTrailForOrg(tx, s.vault, o.org_id));
  return { orgs: orgsToPurge.length, entriesPurged };
}

export function lastSlot(trigger: { config?: Record<string, unknown> }, now: Date): Date | null {
  const c = trigger.config ?? {};
  if (typeof c.intervalMinutes === "number" && c.intervalMinutes >= 1) {
    const ms = Math.floor(c.intervalMinutes) * 60_000;
    return new Date(Math.floor(now.getTime() / ms) * ms);
  }
  if (typeof c.cron === "string") {
    try {
      const expr = CronExpressionParser.parse(c.cron, { currentDate: now, tz: typeof c.timezone === "string" ? c.timezone : "Africa/Nairobi" });
      return expr.prev().toDate();
    } catch { return null; }
  }
  return null;
}

export async function purgeMemory(s: AppServices): Promise<{ eventsPurged: number; recordsPurged: number }> {
  const [r] = await s.database.db.execute<{ events_purged: string; records_purged: string }>(sql`select * from kz_memory_purge()`);
  return { eventsPurged: Number(r?.events_purged ?? 0), recordsPurged: Number(r?.records_purged ?? 0) };
}

/** Desktop Link housekeeping: delete expired server copies, expire stale proposals, prompts and pairing codes. */
export async function purgeDevices(s: AppServices): Promise<{ filesPurged: number; proposalsExpired: number; promptsExpired: number; pairingsExpired: number }> {
  const [r] = await s.database.db.execute<{ files_purged: string; proposals_expired: string; prompts_expired: string; pairings_expired: string }>(sql`select * from kz_device_housekeeping()`);
  // A run waiting on a question that nobody answered in time is released (as expired) so it can finish.
  for (const orgId of await orgsWithDesktopWaits(s)) await resolveDesktopWaits(s, orgId);
  return { filesPurged: Number(r?.files_purged ?? 0), proposalsExpired: Number(r?.proposals_expired ?? 0), promptsExpired: Number(r?.prompts_expired ?? 0), pairingsExpired: Number(r?.pairings_expired ?? 0) };
}

export function startScheduler(s: AppServices, log: FastifyBaseLogger): () => Promise<void> {
  const redis = new Redis(s.config.REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: false });
  redis.on("error", () => {});
  const lock = async (key: string, ttlSec: number) => (await redis.set(key, "1", "EX", ttlSec, "NX")) === "OK";
  let stopped = false;

  const tickSchedules = async () => {
    const now = new Date();
    const rows = await s.database.db.execute<{ id: string; org_id: string; version: number; trigger: { config?: Record<string, unknown> } }>(
      sql`select id, org_id, version, trigger from kz_scheduled_workflows()`);
    for (const w of rows) {
      const slot = lastSlot(w.trigger, now);
      if (!slot || now.getTime() - slot.getTime() > 90_000) continue;
      if (!(await lock(`kz:sched:${w.id}:${slot.getTime()}`, 3600))) continue;
      try {
        const created = await s.database.withOrg(w.org_id, (tx) =>
          createRun(tx, { orgId: w.org_id, kind: "workflow", refId: w.id, input: { schedule: { firedAt: slot.toISOString() } } }));
        await dispatch(s.enqueuer, created.job);
        log.info({ workflowId: w.id, runId: created.runId }, "scheduled workflow run");
      } catch (err) {
        log.warn({ err, workflowId: w.id }, "scheduled run failed");
      }
    }
  };
  const tickPurge = async () => {
    const hour = Math.floor(Date.now() / 3600_000);
    if (!(await lock(`kz:memory-purge:${hour}`, 7200))) return;
    const r = await purgeMemory(s);
    const idem = await s.database.db.execute(sql`delete from idempotency_keys where created_at < now() - interval '24 hours'`);
    const t = await purgeTrail(s).catch((err) => { log.warn({ err }, "trail purge failed"); return { orgs: 0, entriesPurged: 0 }; });
    const dv = await purgeDevices(s).catch((err) => { log.warn({ err }, "device housekeeping failed"); return null; });
    log.info({ ...r, devices: dv, idempotencyKeysPurged: idem.count ?? 0, trailEntriesPurged: t.entriesPurged }, "hourly purge");
  };

  const t1 = setInterval(() => { if (!stopped && s.config.SCHEDULER_ENABLED) tickSchedules().catch((err) => log.warn({ err }, "scheduler tick failed")); }, 30_000);
  const t2 = setInterval(() => { if (!stopped && s.config.MEMORY_PURGE_ENABLED) tickPurge().catch((err) => log.warn({ err }, "memory purge failed")); }, 5 * 60_000);
  t1.unref(); t2.unref();
  return async () => { stopped = true; clearInterval(t1); clearInterval(t2); redis.disconnect(); };
}
