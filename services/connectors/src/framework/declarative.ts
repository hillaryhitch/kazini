/**
 * Declarative HTTP connectors (generated / tenant-custom manifests, ARCHITECTURE §10).
 *
 * Request building:
 *  - URL = manifest.http.baseUrl + action.path, with {param} placeholders filled from input
 *    (URL-encoded; "." and ".." refused) — the final origin must equal the baseUrl origin.
 *  - query = the input fields listed in action.query.
 *  - body (when action.body = "json") = input.body if present, otherwise every remaining input field.
 *  - auth = credential applied per manifest.http.authPlacement (default: Bearer for bearer/oauth2,
 *    X-API-Key header for api_key, Basic for basic).
 */
import type { ConnectorManifest } from "@kazini/shared";
import { applyCredential } from "./auth.js";
import { ConnectorError } from "./errors.js";
import type { ActionDefinition, ConnectorDefinition } from "./types.js";

type HttpSpec = NonNullable<ConnectorManifest["http"]>;
type HttpActionSpec = HttpSpec["actions"][string];

export function buildDeclarativeUrl(baseUrl: string, path: string, input: Record<string, unknown>, used: Set<string>): URL {
  const base = new URL(baseUrl);
  if (base.protocol !== "https:" && base.protocol !== "http:") throw new ConnectorError("invalid_request", "Manifest baseUrl must be http(s)");
  if (!path.startsWith("/") || path.startsWith("//") || /[\s\\]/.test(path)) {
    throw new ConnectorError("invalid_request", "Manifest action path must be an absolute path");
  }
  const filled = path.replace(/\{([^}/]+)\}/g, (_m, name: string) => {
    const v = input[name];
    if (v === undefined || v === null || v === "") throw new ConnectorError("invalid_input", `Missing path parameter "${name}"`);
    const str = String(v);
    if (str === "." || str === "..") throw new ConnectorError("invalid_input", `Invalid path parameter "${name}"`);
    used.add(name);
    return encodeURIComponent(str);
  });
  const basePath = base.pathname.replace(/\/+$/, "");
  const url = new URL(base.origin);
  const [p, q] = filled.split("?", 2);
  url.pathname = `${basePath}${p}`;
  if (q) url.search = q;
  if (url.origin !== base.origin) throw new ConnectorError("invalid_request", "Manifest path escapes the baseUrl origin");
  return url;
}

function makeAction(manifest: ConnectorManifest, http: HttpSpec, key: string, spec: HttpActionSpec): ActionDefinition {
  const meta = manifest.actions.find((a) => a.key === key)!;
  return {
    meta: {
      name: meta.name,
      description: meta.description,
      risk: meta.risk,
      inputSchema: meta.inputSchema,
      outputSchema: meta.outputSchema,
    },
    async run(ctx, input) {
      const used = new Set<string>();
      const url = buildDeclarativeUrl(http.baseUrl, spec.path, input, used);
      const query: Record<string, string> = {};
      for (const q of spec.query) {
        const v = input[q];
        if (v === undefined || v === null) continue;
        used.add(q);
        query[q] = typeof v === "object" ? JSON.stringify(v) : String(v);
      }
      let json: unknown;
      if (spec.body === "json" && spec.method !== "GET" && spec.method !== "DELETE") {
        if (input.body !== undefined) json = input.body;
        else {
          const rest = Object.fromEntries(Object.entries(input).filter(([k]) => !used.has(k)));
          json = Object.keys(rest).length ? rest : undefined;
        }
      }
      const headers: Record<string, string> = {};
      applyCredential(ctx.credential, http.authPlacement, headers, query);
      const res = await ctx.http.request({
        method: spec.method,
        url,
        headers,
        query,
        json,
        serviceName: manifest.name,
      });
      return { status: res.status, data: res.data };
    },
  };
}

/** Turn a (validated) manifest into an executable connector definition. */
export function connectorFromManifest(manifest: ConnectorManifest): ConnectorDefinition {
  const http = manifest.http;
  if (!http) throw new ConnectorError("invalid_request", "Manifest has no http definition and is not a built-in connector");
  const actions: Record<string, ActionDefinition> = {};
  for (const a of manifest.actions) {
    const spec = http.actions[a.key];
    if (!spec) continue;
    actions[a.key] = makeAction(manifest, http, a.key, spec);
  }
  return {
    key: manifest.key,
    name: manifest.name,
    category: manifest.category,
    icon: manifest.icon ?? "🔌",
    description: manifest.description,
    auth: { type: manifest.auth.type, fields: manifest.auth.fields },
    actions,
  };
}
