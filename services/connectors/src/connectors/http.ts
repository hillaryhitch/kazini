import { applyCredential } from "../framework/auth.js";
import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import type { HttpMethod } from "../http/client.js";

const FORBIDDEN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "upgrade", "te", "trailer", "keep-alive", "proxy-authorization", "expect"]);
const DROP_RESPONSE_HEADERS = new Set(["set-cookie", "set-cookie2"]);

const common = {
  url: s.str("Absolute http(s) URL", { format: "uri" }),
  headers: { type: "object", additionalProperties: { type: "string" }, description: "Request headers" },
  query: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] }, description: "Query parameters" },
  auth: s.obj(
    {
      placement: s.str("Where to put the credential", { enum: ["header", "query"] }),
      name: s.str("Header or query parameter name (default Authorization / X-API-Key)"),
      prefix: s.str("Value prefix, e.g. 'Bearer '"),
    },
    [],
    { description: "How to apply the attached credential (the secret comes from the credential, never from input)" },
  ),
  responseType: s.str("How to decode the response", { enum: ["auto", "json", "text"], default: "auto" }),
  timeoutMs: s.int("Timeout in ms", { minimum: 100, maximum: 120000 }),
  followRedirects: s.bool("Follow redirects (max 5, each re-checked)", { default: true }),
};

interface HttpInput {
  method?: HttpMethod;
  url: string;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean>;
  body?: unknown;
  bodyType?: "json" | "form" | "text" | "none";
  auth?: { placement?: "header" | "query"; name?: string; prefix?: string };
  responseType?: "auto" | "json" | "text";
  timeoutMs?: number;
  followRedirects?: boolean;
}

/**
 * Hosts a credential attached to the generic HTTP connector may be sent to: `allowedHosts`
 * (comma/space separated hostnames, "*.example.com" wildcards) and/or the host of `baseUrl`.
 * A credential without a binding is refused, so a prompt-injected agent cannot ship the secret to
 * an arbitrary URL.
 */
export function credentialHosts(data: Record<string, string>): string[] {
  const hosts: string[] = [];
  for (const h of (data.allowedHosts ?? "").split(/[\s,]+/)) if (h.trim()) hosts.push(h.trim().toLowerCase().replace(/\.$/, ""));
  if (data.baseUrl) {
    try {
      hosts.push(new URL(data.baseUrl).hostname.toLowerCase());
    } catch {
      throw new ConnectorError("credential_mismatch", "Credential baseUrl is not a valid URL");
    }
  }
  return hosts;
}

export function hostAllowed(hostname: string, allowed: string[]): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return allowed.some((a) => (a.startsWith("*.") ? h.endsWith(a.slice(1)) && h.length > a.length - 1 : h === a));
}

async function doRequest(ctx: ActionContext, input: HttpInput) {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    if (FORBIDDEN_HEADERS.has(k.toLowerCase())) throw new ConnectorError("invalid_input", `Header ${k} cannot be set`);
    headers[k.toLowerCase()] = v;
  }
  const query: Record<string, string> = Object.fromEntries(Object.entries(input.query ?? {}).map(([k, v]) => [k, String(v)]));
  let sensitiveHeaders: string[] | undefined;
  if (ctx.credential) {
    const allowed = credentialHosts(ctx.credential.data);
    if (!allowed.length) {
      throw new ConnectorError("credential_mismatch", 'This credential is not bound to any host; add "allowedHosts" (or "baseUrl") to it before using it with the HTTP connector');
    }
    let target: URL;
    try {
      target = new URL(input.url);
    } catch {
      throw new ConnectorError("invalid_input", "Invalid URL");
    }
    if (!hostAllowed(target.hostname, allowed)) {
      throw new ConnectorError("blocked", `The attached credential may only be sent to: ${allowed.join(", ")}`);
    }
    const before = { ...headers };
    const queryBefore = new Set(Object.keys(query));
    const placement = input.auth?.placement || input.auth?.name
      ? { in: input.auth.placement ?? "header", name: input.auth.name ?? (input.auth.placement === "query" ? "api_key" : "Authorization"), prefix: input.auth.prefix }
      : undefined;
    applyCredential(ctx.credential, placement, headers, query);
    sensitiveHeaders = Object.keys(headers).filter((k) => headers[k] !== before[k]);
    // A secret placed in the query string must never be replayed to a redirect target.
    if (Object.keys(query).some((k) => !queryBefore.has(k))) input = { ...input, followRedirects: false };
  }
  const method = (input.method ?? "GET").toUpperCase() as HttpMethod;
  const bodyType = input.bodyType ?? (input.body === undefined ? "none" : typeof input.body === "string" ? "text" : "json");
  const hasBody = input.body !== undefined && bodyType !== "none" && method !== "GET" && method !== "HEAD";
  const res = await ctx.http.request({
    method,
    url: input.url,
    headers,
    query,
    json: hasBody && bodyType === "json" ? input.body : undefined,
    form: hasBody && bodyType === "form" ? (input.body as Record<string, string>) : undefined,
    body: hasBody && bodyType === "text" ? String(input.body) : undefined,
    responseType: input.responseType ?? "auto",
    timeoutMs: input.timeoutMs,
    followRedirects: input.followRedirects,
    sensitiveHeaders,
    throwOnHttpError: false,
  });
  const outHeaders = Object.fromEntries(Object.entries(res.headers).filter(([k]) => !DROP_RESPONSE_HEADERS.has(k)));
  return { status: res.status, ok: res.status < 400, url: res.url, headers: outHeaders, body: res.data };
}

export default defineConnector({
  key: "http",
  name: "HTTP Request",
  category: "core",
  icon: "curl",
  description: "Call any HTTP(S) API. Private/internal addresses are blocked unless allow-listed.",
  auth: {
    type: "none",
    fields: [
      { key: "allowedHosts", label: "Hosts this credential may be sent to (comma separated, *.example.com allowed)", secret: false, optional: true },
      { key: "baseUrl", label: "Or: base URL whose host the credential is bound to", secret: false, optional: true },
    ],
    optional: true,
    accepts: ["bearer", "basic", "api_key", "oauth2", "custom"],
  },
  actions: {
    get: action<HttpInput>(
      {
        name: "GET request",
        description: "Fetch a URL with GET or HEAD (read-only).",
        risk: "low",
        inputSchema: s.obj({ method: s.str("GET or HEAD", { enum: ["GET", "HEAD"], default: "GET" }), ...common }, ["url"]),
      },
      (ctx, input) => doRequest(ctx, input),
    ),
    request: action<HttpInput>(
      {
        name: "HTTP request",
        description: "Send an HTTP request with any method and body. Can change external systems.",
        risk: "high",
        inputSchema: s.obj(
          {
            method: s.str("HTTP method", { enum: ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"], default: "GET" }),
            ...common,
            body: s.any("Request body (object for json/form, string for text)"),
            bodyType: s.str("Body encoding", { enum: ["json", "form", "text", "none"] }),
          },
          ["url"],
        ),
      },
      (ctx, input) => doRequest(ctx, input),
    ),
  },
});
