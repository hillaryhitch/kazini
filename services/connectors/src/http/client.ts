/**
 * The only HTTP client connectors may use.
 *
 * - SSRF protection: URL scheme + destination checked before every hop (including redirects), and
 *   the socket's DNS lookup is pinned to validated addresses (see NetPolicy.lookup).
 * - Manual redirect handling (max 5); credentials are stripped when a redirect leaves the origin.
 * - Overall timeout per attempt, response size cap (streamed, aborts early).
 * - Retries with exponential backoff + jitter for idempotent requests on 429/5xx/network errors,
 *   honouring Retry-After.
 * - Never logs headers, bodies or query strings.
 */
import { Agent, request, fetch as undiciFetch, type Dispatcher } from "undici";
import { ConnectorError, excerpt } from "../framework/errors.js";
import type { NetPolicy } from "./ssrf.js";

export type HttpMethod = "GET" | "HEAD" | "OPTIONS" | "POST" | "PUT" | "PATCH" | "DELETE";
export type QueryValue = string | number | boolean | null | undefined | Array<string | number | boolean>;

export interface HttpRequestOptions {
  method?: HttpMethod;
  url: string | URL;
  headers?: Record<string, string | undefined>;
  query?: Record<string, QueryValue>;
  /** JSON body (sets content-type). */
  json?: unknown;
  /** application/x-www-form-urlencoded body. */
  form?: Record<string, string | number | boolean | undefined> | URLSearchParams;
  /** Raw body. */
  body?: string | Uint8Array;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Override retry count (only applied to idempotent requests). */
  retries?: number;
  /** Mark a non-idempotent method as safe to retry (e.g. a POST search or a request with an idempotency key). */
  idempotent?: boolean;
  responseType?: "auto" | "json" | "text" | "buffer";
  /** Throw a ConnectorError for non-2xx responses (default true). */
  throwOnHttpError?: boolean;
  followRedirects?: boolean;
  /** Extra header names (e.g. a custom credential header) stripped when a redirect leaves the origin. */
  sensitiveHeaders?: string[];
  /** Prefix for error messages, e.g. "Slack API". */
  serviceName?: string;
  /** Extract a human-readable error from an error response body. */
  describeError?: (data: unknown, status: number) => string | undefined;
  signal?: AbortSignal;
}

export interface HttpResponse<T = unknown> {
  status: number;
  headers: Record<string, string>;
  data: T;
  raw: Buffer;
  url: string;
  text(): string;
}

export interface HttpClientOptions {
  policy: NetPolicy;
  timeoutMs: number;
  maxResponseBytes: number;
  retries: number;
  /** Inject a dispatcher (tests use undici MockAgent). Defaults to an Agent pinned to NetPolicy.lookup. */
  dispatcher?: Dispatcher;
  baseDelayMs?: number;
  maxRetryAfterMs?: number;
  userAgent?: string;
  log?: (msg: string, data: Record<string, unknown>) => void;
}

const MAX_REDIRECTS = 5;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const IDEMPOTENT = new Set<HttpMethod>(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);
const RETRY_ERROR_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);

export class HttpStatusError extends ConnectorError {
  readonly response: { status: number; data: unknown; headers: Record<string, string> };
  constructor(message: string, response: { status: number; data: unknown; headers: Record<string, string> }) {
    super(response.status === 429 ? "rate_limited" : response.status === 404 ? "not_found" : "upstream_error", message, {
      status: response.status,
    });
    this.response = response;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function parseRetryAfter(value: string | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const t = Date.parse(v);
  if (!Number.isNaN(t)) return Math.max(0, t - now);
  return undefined;
}

export function appendQuery(url: URL, query: Record<string, QueryValue> | undefined): void {
  if (!query) return;
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, String(item));
    else url.searchParams.append(k, String(v));
  }
}

function flattenHeaders(h: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

function errorCode(e: unknown): string | undefined {
  if (e && typeof e === "object") {
    const c = (e as { code?: unknown }).code;
    if (typeof c === "string") return c;
    const cause = (e as { cause?: unknown }).cause;
    if (cause) return errorCode(cause);
  }
  return undefined;
}

/** Best-effort extraction of an error message from common API error shapes. */
export function genericErrorMessage(data: unknown): string | undefined {
  if (typeof data === "string") return data ? excerpt(data) : undefined;
  if (!data || typeof data !== "object") return undefined;
  const d = data as Record<string, unknown>;
  const pick = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
  const err = d.error;
  if (typeof err === "string") return pick(d.error_description) ? `${err}: ${d.error_description as string}` : err;
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    return pick(e.message) ?? pick(e.code) ?? pick(e.status);
  }
  if (Array.isArray(d.errors) && d.errors.length) {
    const first = d.errors[0] as unknown;
    if (typeof first === "string") return first;
    if (first && typeof first === "object") return pick((first as Record<string, unknown>).message);
  }
  if (Array.isArray(d.errorMessages) && typeof d.errorMessages[0] === "string") return d.errorMessages[0];
  return pick(d.message) ?? pick(d.errorMessage) ?? pick(d.detail) ?? pick(d.title);
}

export class HttpClient {
  private readonly opts: HttpClientOptions;
  readonly dispatcher: Dispatcher;
  readonly policy: NetPolicy;

  constructor(opts: HttpClientOptions) {
    this.opts = opts;
    this.policy = opts.policy;
    this.dispatcher =
      opts.dispatcher ??
      new Agent({
        connect: { lookup: opts.policy.lookup as never, timeout: 10_000 },
        headersTimeout: opts.timeoutMs,
        bodyTimeout: opts.timeoutMs,
        connections: 64,
      });
  }

  /** A derived client bound to an abort signal (e.g. the action deadline). */
  withSignal(signal: AbortSignal): HttpClient {
    const parent = this;
    const child = Object.create(parent) as HttpClient;
    child.request = (o) => parent.request({ ...o, signal: o.signal ? AbortSignal.any([o.signal, signal]) : signal });
    return child;
  }

  async request<T = unknown>(o: HttpRequestOptions): Promise<HttpResponse<T>> {
    const method: HttpMethod = (o.method ?? "GET").toUpperCase() as HttpMethod;
    let url: URL;
    try {
      url = new URL(String(o.url));
    } catch {
      throw new ConnectorError("invalid_input", "Invalid URL");
    }
    appendQuery(url, o.query);

    const headers: Record<string, string> = { "user-agent": this.opts.userAgent ?? "Kazini-Connectors/0.1" };
    for (const [k, v] of Object.entries(o.headers ?? {})) if (v !== undefined) headers[k.toLowerCase()] = v;

    let body: string | Uint8Array | undefined;
    if (o.json !== undefined) {
      body = JSON.stringify(o.json);
      headers["content-type"] ??= "application/json";
    } else if (o.form !== undefined) {
      const params =
        o.form instanceof URLSearchParams
          ? o.form
          : new URLSearchParams(
              Object.entries(o.form)
                .filter(([, v]) => v !== undefined)
                .map(([k, v]) => [k, String(v)]),
            );
      body = params.toString();
      headers["content-type"] ??= "application/x-www-form-urlencoded";
    } else if (o.body !== undefined) {
      body = o.body;
    }
    headers.accept ??= "application/json, text/plain;q=0.9, */*;q=0.8";

    const idempotent = o.idempotent ?? IDEMPOTENT.has(method);
    const maxRetries = idempotent ? (o.retries ?? this.opts.retries) : 0;
    const baseDelay = this.opts.baseDelayMs ?? 300;
    const maxRetryAfter = this.opts.maxRetryAfterMs ?? 30_000;

    for (let attempt = 0; ; attempt++) {
      let res: HttpResponse<T>;
      try {
        res = await this.once<T>(method, url, headers, body, o);
      } catch (e) {
        const code = errorCode(e);
        if (attempt < maxRetries && !(e instanceof ConnectorError) && code && RETRY_ERROR_CODES.has(code)) {
          await sleep(baseDelay * 2 ** attempt + Math.random() * baseDelay, o.signal);
          continue;
        }
        throw this.mapError(e, o);
      }
      if (RETRY_STATUS.has(res.status) && attempt < maxRetries) {
        const ra = parseRetryAfter(res.headers["retry-after"]);
        if (ra === undefined || ra <= maxRetryAfter) {
          const delay = ra ?? baseDelay * 2 ** attempt + Math.random() * baseDelay;
          await sleep(delay, o.signal).catch((e: unknown) => {
            throw this.mapError(e, o);
          });
          continue;
        }
      }
      if (res.status >= 400 && o.throwOnHttpError !== false) {
        const svc = o.serviceName ?? url.hostname;
        const detail = o.describeError?.(res.data, res.status) ?? genericErrorMessage(res.data);
        throw new HttpStatusError(`${svc} returned HTTP ${res.status}${detail ? `: ${excerpt(detail)}` : ""}`, {
          status: res.status,
          data: res.data,
          headers: res.headers,
        });
      }
      return res;
    }
  }

  private mapError(e: unknown, o: HttpRequestOptions): Error {
    if (e instanceof ConnectorError) return e;
    const name = (e as { name?: string })?.name;
    const code = errorCode(e);
    if (name === "TimeoutError" || code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT" || code === "UND_ERR_CONNECT_TIMEOUT") {
      return new ConnectorError("timeout", `${o.serviceName ?? "Request"} timed out`);
    }
    if (name === "AbortError") return new ConnectorError("timeout", `${o.serviceName ?? "Request"} was aborted (deadline exceeded)`);
    // A ConnectorError raised inside our lookup surfaces as the cause of a socket error.
    let c: unknown = e;
    for (let i = 0; i < 4 && c; i++) {
      if (c instanceof ConnectorError) return c;
      c = (c as { cause?: unknown }).cause;
    }
    return new ConnectorError("upstream_error", `${o.serviceName ?? "Request"} failed: network error${code ? ` (${code})` : ""}`);
  }

  private async once<T>(
    method0: HttpMethod,
    url0: URL,
    headers0: Record<string, string>,
    body0: string | Uint8Array | undefined,
    o: HttpRequestOptions,
  ): Promise<HttpResponse<T>> {
    const timeoutMs = o.timeoutMs ?? this.opts.timeoutMs;
    const cap = o.maxResponseBytes ?? this.opts.maxResponseBytes;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = o.signal ? AbortSignal.any([o.signal, timeoutSignal]) : timeoutSignal;

    let method = method0;
    let url = url0;
    let headers = { ...headers0 };
    let body = body0;
    const started = Date.now();

    for (let hop = 0; ; hop++) {
      await this.policy.checkUrl(url);
      const res = await request(url, {
        method,
        headers,
        body,
        signal,
        dispatcher: this.dispatcher,
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs,
      });
      const resHeaders = flattenHeaders(res.headers as Record<string, string | string[] | undefined>);
      const location = resHeaders.location;
      if (o.followRedirects !== false && [301, 302, 303, 307, 308].includes(res.statusCode) && location) {
        await res.body.dump().catch(() => undefined);
        if (hop >= MAX_REDIRECTS) throw new ConnectorError("upstream_error", "Too many redirects");
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          throw new ConnectorError("upstream_error", "Invalid redirect location");
        }
        if (next.origin !== url.origin) {
          // Never forward credentials to another origin.
          for (const h of ["authorization", "cookie", "proxy-authorization", "x-api-key", "api-key", "apikey", ...(o.sensitiveHeaders ?? [])]) delete headers[h.toLowerCase()];
        }
        if (res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
          headers = Object.fromEntries(Object.entries(headers).filter(([k]) => k !== "content-type" && k !== "content-length"));
        }
        url = next;
        continue;
      }

      const declared = Number(resHeaders["content-length"]);
      if (Number.isFinite(declared) && declared > cap) {
        res.body.destroy();
        throw new ConnectorError("response_too_large", `Response exceeds the ${cap} byte limit`);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of res.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        size += buf.length;
        if (size > cap) {
          res.body.destroy();
          throw new ConnectorError("response_too_large", `Response exceeds the ${cap} byte limit`);
        }
        chunks.push(buf);
      }
      const raw = Buffer.concat(chunks);
      this.opts.log?.("http request", {
        method,
        host: url.hostname,
        path: url.pathname,
        status: res.statusCode,
        ms: Date.now() - started,
        bytes: size,
      });
      const data = decodeBody(raw, resHeaders["content-type"], o.responseType ?? "auto", method) as T;
      return { status: res.statusCode, headers: resHeaders, data, raw, url: url.toString(), text: () => raw.toString("utf8") };
    }
  }

  /**
   * fetch-compatible function with the same SSRF rules (used by the MCP SDK). Redirects are refused.
   */
  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    await this.policy.checkUrl(url);
    const res = await undiciFetch(url, {
      ...(init as Record<string, unknown>),
      redirect: "manual",
      dispatcher: this.dispatcher,
    } as never);
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel().catch(() => undefined);
      throw new ConnectorError("blocked", "Server attempted a redirect; redirects are not followed for this request");
    }
    return res as unknown as Response;
  };
}

function decodeBody(raw: Buffer, contentType: string | undefined, mode: HttpRequestOptions["responseType"], method: string): unknown {
  if (mode === "buffer") return raw;
  if (method === "HEAD" || raw.length === 0) return mode === "text" ? "" : null;
  const text = raw.toString("utf8");
  if (mode === "text") return text;
  const ct = (contentType ?? "").toLowerCase();
  if (mode === "json" || ct.includes("json")) {
    try {
      return JSON.parse(text);
    } catch {
      if (mode === "json") throw new ConnectorError("upstream_error", "Upstream returned invalid JSON");
      return text;
    }
  }
  return text;
}
