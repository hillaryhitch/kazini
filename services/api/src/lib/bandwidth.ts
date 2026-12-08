import { and, eq, sql } from "drizzle-orm";
import type { AppConfig } from "../config.js";
import type { Tx } from "../db/client.js";
import { deviceUsageDaily } from "../db/schema.js";
import type { DesktopPolicy } from "./devices.js";

export type Dir = "up" | "down";
export interface Limits { deviceKbps: number; orgKbps: number; deviceDailyMb: number; orgDailyMb: number }
export type Verdict = { ok: true } | { ok: false; code: "rate_limited" | "daily_quota"; retryAfterSec: number; message: string };

/** Policy value wins when above 0, otherwise the env default (0 means unlimited). */
export function limitsFor(policy: DesktopPolicy, config: AppConfig, dir: Dir): Limits {
  const pick = (a: number, b: number) => (a > 0 ? a : b);
  return dir === "up"
    ? { deviceKbps: pick(policy.deviceUploadKbps, config.DEVICE_UPLOAD_KBPS), orgKbps: pick(policy.orgUploadKbps, config.ORG_UPLOAD_KBPS), deviceDailyMb: pick(policy.deviceDailyUploadMb, config.DEVICE_DAILY_UPLOAD_MB), orgDailyMb: pick(policy.orgDailyUploadMb, config.ORG_DAILY_UPLOAD_MB) }
    : { deviceKbps: pick(policy.deviceDownloadKbps, config.DEVICE_DOWNLOAD_KBPS), orgKbps: pick(policy.orgDownloadKbps, config.ORG_DOWNLOAD_KBPS), deviceDailyMb: pick(policy.deviceDailyDownloadMb, config.DEVICE_DAILY_DOWNLOAD_MB), orgDailyMb: pick(policy.orgDailyDownloadMb, config.ORG_DAILY_DOWNLOAD_MB) };
}

/**
 * Token bucket with a one-second burst. A request larger than the bucket is still let through once the bucket is
 * positive (the balance goes negative), so a chunk bigger than one second of bandwidth can never starve; the debt
 * is then paid back by making the next request wait. Per process, like the other in-memory limiters.
 */
interface Bucket { tokens: number; at: number }
const buckets = new Map<string, Bucket>();
export function resetBuckets() { buckets.clear(); }
function take(key: string, bytes: number, kbps: number, now: number): number {
  if (kbps <= 0) return 0;
  const rate = (kbps * 1024) / 8; // bytes per second
  let b = buckets.get(key);
  if (!b) { b = { tokens: rate, at: now }; buckets.set(key, b); }
  b.tokens = Math.min(rate, b.tokens + ((now - b.at) / 1000) * rate); b.at = now;
  if (b.tokens <= 0) return Math.max(1, Math.ceil(-b.tokens / rate));
  b.tokens -= bytes;
  return 0;
}
/** Spends from the device and organisation buckets; returns how long the caller must wait when either is empty. */
export function rateCheck(orgId: string, deviceId: string, dir: Dir, bytes: number, l: Limits, now = Date.now()): Verdict {
  const w = Math.max(
    take(`${dir}|d|${deviceId}`, bytes, l.deviceKbps, now),
    take(`${dir}|o|${orgId}`, bytes, l.orgKbps, now));
  return w ? { ok: false, code: "rate_limited", retryAfterSec: w, message: `Transfers are being slowed down; try again in ${w}s` } : { ok: true };
}

export const dayOf = (d = new Date()) => d.toISOString().slice(0, 10);
const secsToMidnight = (d = new Date()) => Math.max(1, Math.ceil((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - d.getTime()) / 1000));

export async function usage(tx: Tx, orgId: string, deviceId: string, day = dayOf()) {
  const [d] = await tx.select().from(deviceUsageDaily).where(and(eq(deviceUsageDaily.deviceId, deviceId), eq(deviceUsageDaily.day, day))).limit(1);
  const [o] = await tx.select({ up: sql<number>`coalesce(sum(${deviceUsageDaily.upBytes}),0)::float8`, down: sql<number>`coalesce(sum(${deviceUsageDaily.downBytes}),0)::float8` }).from(deviceUsageDaily).where(and(eq(deviceUsageDaily.orgId, orgId), eq(deviceUsageDaily.day, day)));
  return { device: { up: d?.upBytes ?? 0, down: d?.downBytes ?? 0 }, org: { up: o?.up ?? 0, down: o?.down ?? 0 } };
}
export async function quotaCheck(tx: Tx, orgId: string, deviceId: string, dir: Dir, bytes: number, l: Limits): Promise<Verdict> {
  if (l.deviceDailyMb <= 0 && l.orgDailyMb <= 0) return { ok: true };
  const u = await usage(tx, orgId, deviceId);
  const dv = u.device[dir], ov = u.org[dir];
  const over = (l.deviceDailyMb > 0 && dv + bytes > l.deviceDailyMb * 1_048_576) ? "this computer's" : (l.orgDailyMb > 0 && ov + bytes > l.orgDailyMb * 1_048_576) ? "your organisation's" : "";
  return over ? { ok: false, code: "daily_quota", retryAfterSec: secsToMidnight(), message: `Over ${over} daily ${dir === "up" ? "upload" : "download"} limit; it resets at midnight UTC` } : { ok: true };
}
export async function recordBytes(tx: Tx, orgId: string, deviceId: string, dir: Dir, bytes: number) {
  const up = dir === "up" ? bytes : 0, down = dir === "down" ? bytes : 0;
  await tx.insert(deviceUsageDaily).values({ orgId, deviceId, day: dayOf(), upBytes: up, downBytes: down })
    .onConflictDoUpdate({ target: [deviceUsageDaily.deviceId, deviceUsageDaily.day], set: { upBytes: sql`${deviceUsageDaily.upBytes} + ${up}`, downBytes: sql`${deviceUsageDaily.downBytes} + ${down}` } });
}
