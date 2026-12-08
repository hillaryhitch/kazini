/**
 * TrailRecorder (ARCHITECTURE.md §15): ordered, buffered writer of agent-trail entries for one run.
 *
 * - record() never throws and never blocks; entries are buffered in order.
 * - flush() sends buffered entries in order on a single promise chain (callers do not need to await
 *   it mid-run). Each batch keeps one idempotency key across retries, so a retried batch is written
 *   once. Failures are retried with exponential backoff; a batch that still fails stays queued (order
 *   kept) and is retried on the next flush.
 * - flush({final:true}) is awaited at finish/pause/error. If entries still cannot be delivered the
 *   recorder logs an error, drops them and sets `incomplete` so the run output can say
 *   `trailIncomplete: true`. The run itself never fails because of the trail.
 * - Secret-looking keys are stripped here too (the api strips them again); credentials are never passed in.
 */
import { randomUUID } from "node:crypto";
import type { TrailKind } from "@kazini/shared";
import type { InternalApi } from "./clients/api.js";
import type { Logger } from "./logger.js";
import { backoffMs, errorMessage, safeStringify, sleep, truncateBytes } from "./util.js";

export type TrailActor = "agent" | "human" | "system";
export interface TrailEntry {
  runId: string | null;
  kind: TrailKind;
  actor: TrailActor;
  summary: string;
  data: Record<string, unknown>;
  sensitive?: Record<string, unknown>;
}

export interface TrailTotals {
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  activeSeconds: number;
  toolCalls: number;
}
export const emptyTotals = (): TrailTotals => ({ llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, activeSeconds: 0, toolCalls: 0 });

export interface TrailOptions {
  retries: number;
  retryBaseMs: number;
  retryCapMs: number;
  maxBatch: number;
  maxBatchBytes: number;
  maxSensitiveBytes: number;
}
export const DEFAULT_TRAIL_OPTIONS: TrailOptions = {
  retries: 6, retryBaseMs: 500, retryCapMs: 8_000, maxBatch: 200, maxBatchBytes: 8 * 1024 * 1024, maxSensitiveBytes: 2 * 1024 * 1024,
};

const SECRET_KEY_SUFFIXES = ["password", "passwd", "passphrase", "secret", "apikey", "authorization", "accesstoken", "refreshtoken", "idtoken", "authtoken", "bearertoken", "sessiontoken", "privatekey", "cookie", "clientsecret", "xkzinternaltoken"];
const SECRET_KEY_EXACT = new Set(["token", "pin", "credential", "credentials", "auth", "secretkey", "accesskey", "otp"]);
export function isSecretKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return !!k && (SECRET_KEY_EXACT.has(k) || SECRET_KEY_SUFFIXES.some((s) => k.endsWith(s)));
}
/** JSON-clean copy with credential-like keys removed (defence in depth; the api screens again). */
export function stripSecrets(v: unknown, depth = 0): unknown {
  if (v === null || v === undefined) return v ?? null;
  if (depth > 24) return "[depth limit]";
  if (Array.isArray(v)) return v.map((x) => stripSecrets(x, depth + 1));
  if (typeof v === "object") {
    if (v instanceof Date) return v.toISOString();
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (x === undefined || typeof x === "function") continue;
      out[k] = isSecretKey(k) && x !== null && x !== "" ? "[REDACTED]" : stripSecrets(x, depth + 1);
    }
    return out;
  }
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "bigint") return v.toString();
  return v;
}

/** One line, ≤500 chars. */
export function oneLine(s: string, max = 500): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t || "(no summary)";
}
/** Short quoted excerpt for summaries. */
export const q = (s: string, max = 80) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};

export class TrailRecorder {
  private buffer: TrailEntry[] = [];
  private queue: Array<{ key: string; entries: TrailEntry[] }> = [];
  private chain: Promise<void> = Promise.resolve();
  private readonly opts: TrailOptions;
  /** True once entries were dropped after exhausting retries on a final flush. */
  incomplete = false;
  dropped = 0;
  totals: TrailTotals = emptyTotals();

  constructor(
    private readonly api: InternalApi,
    readonly orgId: string,
    readonly runId: string,
    private readonly log: Logger,
    opts: Partial<TrailOptions> = {},
  ) {
    this.opts = { ...DEFAULT_TRAIL_OPTIONS, ...opts };
  }

  /** Bind run totals to an object persisted with the run state (so they survive pause/resume). */
  bindTotals(t: TrailTotals | undefined): TrailTotals {
    if (t) this.totals = Object.assign(t, { ...emptyTotals(), ...t });
    return this.totals;
  }

  record(kind: TrailKind, summary: string, data: Record<string, unknown> = {}, sensitive?: Record<string, unknown>, actor: TrailActor = "agent"): void {
    try {
      let sens = sensitive ? (stripSecrets(sensitive) as Record<string, unknown>) : undefined;
      if (sens) {
        const s = safeStringify(sens);
        if (Buffer.byteLength(s) > this.opts.maxSensitiveBytes) sens = { truncated: true, originalBytes: Buffer.byteLength(s), preview: truncateBytes(s, this.opts.maxSensitiveBytes) };
        if (Object.keys(sens).length === 0) sens = undefined;
      }
      this.buffer.push({ runId: this.runId, kind, actor, summary: oneLine(summary), data: stripSecrets(data) as Record<string, unknown>, ...(sens ? { sensitive: sens } : {}) });
    } catch (err) {
      this.log.warn({ runId: this.runId, err: errorMessage(err) }, "trail record failed");
    }
  }

  get pendingCount(): number {
    return this.buffer.length + this.queue.reduce((a, b) => a + b.entries.length, 0);
  }

  /** Send everything buffered so far, in order. Never rejects. */
  flush(opts: { final?: boolean } = {}): Promise<void> {
    this.batchBuffer();
    this.chain = this.chain.then(() => this.drain(!!opts.final)).catch((err) => this.log.warn({ runId: this.runId, err: errorMessage(err) }, "trail flush failed"));
    return this.chain;
  }

  private batchBuffer() {
    while (this.buffer.length) {
      const entries: TrailEntry[] = [];
      let bytes = 0;
      while (this.buffer.length && entries.length < this.opts.maxBatch) {
        const size = Buffer.byteLength(safeStringify(this.buffer[0]));
        if (entries.length && bytes + size > this.opts.maxBatchBytes) break;
        entries.push(this.buffer.shift()!);
        bytes += size;
      }
      this.queue.push({ key: randomUUID(), entries });
    }
  }

  private async drain(final: boolean) {
    while (this.queue.length) {
      const batch = this.queue[0]!;
      let ok = false;
      for (let attempt = 0; attempt <= this.opts.retries; attempt++) {
        try {
          await this.api.postTrail({ orgId: this.orgId, entries: batch.entries }, batch.key);
          ok = true;
          break;
        } catch (err) {
          if (attempt === this.opts.retries) {
            this.log.warn({ runId: this.runId, err: errorMessage(err), entries: batch.entries.length, final }, "trail batch not delivered");
            break;
          }
          await sleep(backoffMs(attempt, this.opts.retryBaseMs, this.opts.retryCapMs));
        }
      }
      if (ok) {
        this.queue.shift();
        continue;
      }
      if (!final) return; // keep the batch (and order); the next flush retries it
      // Final flush: give up on what is left.
      const lost = this.queue.reduce((a, b) => a + b.entries.length, 0);
      this.queue = [];
      this.dropped += lost;
      this.incomplete = true;
      this.log.error({ runId: this.runId, dropped: lost }, "agent trail is incomplete: entries could not be delivered to the api");
      return;
    }
  }

  /** Output fragment for the run record. */
  outputFlag(): Record<string, unknown> {
    return this.incomplete ? { trailIncomplete: true } : {};
  }
}

/** New recorder for a run, configured from runtime config. */
export function createTrail(deps: { api: InternalApi; log: Logger; cfg: { trail: { retries: number; retryBaseMs: number; retryCapMs: number } } }, orgId: string, runId: string, log?: Logger): TrailRecorder {
  return new TrailRecorder(deps.api, orgId, runId, log ?? deps.log, deps.cfg.trail);
}
