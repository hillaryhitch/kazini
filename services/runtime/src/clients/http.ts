import { randomUUID } from "node:crypto";
import { INTERNAL_TOKEN_HEADER } from "@kazini/shared";
import { backoffMs, sleep, truncateBytes } from "../util.js";

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
    readonly url: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  query?: Record<string, string | undefined>;
  timeoutMs?: number;
  /** Retries for network errors / 5xx / 429. POSTs carry an idempotency key so the server can dedupe. */
  retries?: number;
  signal?: AbortSignal;
  /** Fixed idempotency key (callers that retry at a higher level reuse it across calls). */
  idempotencyKey?: string;
}

/**
 * Small JSON-over-HTTP client for service-to-service calls with the internal token.
 * Never logs or echoes the token.
 */
export class InternalHttp {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly defaults: { timeoutMs: number; retries: number } = { timeoutMs: 30_000, retries: 3 },
  ) {}

  async request<T = unknown>(path: string, opts: RequestOptions = {}): Promise<T> {
    const method = opts.method ?? "GET";
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
    const retries = opts.retries ?? this.defaults.retries;
    const idempotencyKey = method === "GET" ? undefined : opts.idempotencyKey ?? randomUUID();
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? this.defaults.timeoutMs);
      const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
      let res: Response;
      try {
        const headers: Record<string, string> = { accept: "application/json", [INTERNAL_TOKEN_HEADER]: this.token };
        if (idempotencyKey) headers["x-kz-idempotency-key"] = idempotencyKey;
        if (opts.body !== undefined) headers["content-type"] = "application/json";
        res = await fetch(url, {
          method,
          headers,
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
          signal,
        });
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        lastErr = err;
        if (attempt < retries) {
          await sleep(backoffMs(attempt, 250, 5_000));
          continue;
        }
        throw new HttpError(`${method} ${url.pathname} failed: ${(err as Error).message}`, 0, null, url.pathname);
      }
      const text = await res.text();
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }
      if (res.ok) return parsed as T;
      const retryable = res.status === 429 || res.status >= 500;
      const msg = extractErrorMessage(parsed) ?? res.statusText;
      lastErr = new HttpError(`${method} ${url.pathname} -> ${res.status}: ${truncateBytes(msg, 500)}`, res.status, parsed, url.pathname);
      if (retryable && attempt < retries) {
        const ra = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 10_000) : backoffMs(attempt, 250, 5_000));
        continue;
      }
      throw lastErr;
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}

function extractErrorMessage(body: unknown): string | undefined {
  if (body && typeof body === "object") {
    const e = (body as { error?: unknown }).error;
    if (typeof e === "string") return e;
    if (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string") return (e as { message: string }).message;
    if (typeof (body as { message?: unknown }).message === "string") return (body as { message: string }).message;
  }
  return typeof body === "string" ? body : undefined;
}
