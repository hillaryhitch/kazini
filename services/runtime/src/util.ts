export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Exponential backoff with full jitter. attempt starts at 0. */
export function backoffMs(attempt: number, baseMs = 500, capMs = 15_000): number {
  const exp = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}

export function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    const seen = new WeakSet<object>();
    return JSON.stringify(value, (_k, v) => {
      if (typeof v === "bigint") return v.toString();
      if (v && typeof v === "object") {
        if (seen.has(v)) return "[circular]";
        seen.add(v);
      }
      return v;
    }) ?? "null";
  } catch {
    return String(value);
  }
}

/** Truncate a string to at most maxBytes UTF-8 bytes, appending a marker when cut. */
export function truncateBytes(s: string, maxBytes: number, marker = "…[truncated]"): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.byteLength <= maxBytes) return s;
  const keep = Math.max(0, maxBytes - Buffer.byteLength(marker));
  // Avoid cutting a multi-byte sequence in half.
  let end = keep;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8") + marker;
}

/** Preview of any value for events: JSON-stringified and truncated. */
export function preview(value: unknown, maxBytes = 4096): string {
  return truncateBytes(safeStringify(value), maxBytes);
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : safeStringify(err);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Run async fns with at most `limit` in flight; results keep input order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Deep-clone JSON-compatible data (drops functions/undefined, converts dates). */
export function jsonClone<T>(v: T): T {
  if (v === undefined || v === null || typeof v !== "object") {
    if (typeof v === "number" && !Number.isFinite(v)) return null as T;
    if (typeof v === "bigint") return v.toString() as T;
    return (typeof v === "function" || typeof v === "symbol" ? undefined : v) as T;
  }
  return JSON.parse(safeStringify(v)) as T;
}

export const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled", "budget_exhausted"]);
