import { ConnectorError } from "../../framework/errors.js";
import type { ActionContext } from "../../framework/types.js";
import { credentialHosts, hostAllowed } from "../http.js";

export const MAX_AGENT_TEXT = 100_000;

export const invokeSchema = (extra: Record<string, unknown> = {}, required: string[] = []) => ({
  type: "object",
  properties: {
    ...extra,
    task: { type: "string", minLength: 1, maxLength: MAX_AGENT_TEXT, description: "What the agent should do" },
    context: { type: "object", additionalProperties: true, description: "Optional structured context sent with the task" },
    timeoutMs: { type: "integer", minimum: 1000, maximum: 120000, default: 60000 },
  },
  required: ["task", ...required],
  additionalProperties: false,
});

export interface Described {
  protocol: string;
  name: string;
  description: string;
  skills: string[];
  details: Record<string, unknown>;
}

/** Parse and validate an http(s) URL given as input; never from agent output. */
export function parseUrl(raw: string, label = "url"): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConnectorError("invalid_input", `${label} is not a valid URL`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new ConnectorError("invalid_input", `${label} must be http(s)`);
  if (u.username || u.password) throw new ConnectorError("invalid_input", `${label} must not contain credentials`);
  return u;
}

/**
 * Headers for a credentialed request. The credential is only ever sent to hosts it is bound to
 * (`allowedHosts` / `baseUrl`), so an imported agent cannot ship the secret to another destination.
 */
export function boundAuthHeaders(ctx: ActionContext, target: URL): { headers: Record<string, string>; sensitive: string[] } {
  const d = ctx.credential?.data;
  if (!d) return { headers: {}, sensitive: [] };
  const allowed = credentialHosts(d);
  if (!allowed.length) throw new ConnectorError("credential_mismatch", 'This credential is not bound to a host; add "allowedHosts" before using it');
  if (!hostAllowed(target.hostname, allowed)) throw new ConnectorError("blocked", `The attached credential may only be sent to: ${allowed.join(", ")}`);
  const token = d.token || d.apiKey || d.accessToken;
  if (!token) return { headers: {}, sensitive: [] };
  const name = (d.headerName || "authorization").toLowerCase();
  if (!/^[a-z0-9-]{1,64}$/.test(name) || ["host", "content-length", "transfer-encoding", "connection"].includes(name)) throw new ConnectorError("invalid_input", "Invalid headerName");
  return { headers: { [name]: name === "authorization" ? `Bearer ${token}` : token }, sensitive: [name] };
}

/** Best-effort text extraction from the many shapes agents reply with. */
export function pickText(data: unknown, depth = 0): string {
  if (data === null || data === undefined) return "";
  if (typeof data === "string") return data;
  if (typeof data === "number" || typeof data === "boolean") return String(data);
  if (depth > 4) return "";
  if (Array.isArray(data)) return data.map((d) => pickText(d, depth + 1)).filter(Boolean).join("\n");
  const o = data as Record<string, unknown>;
  for (const k of ["text", "result", "output", "response", "answer", "message", "content", "reply", "completion"]) {
    if (k in o) {
      const t = pickText(o[k], depth + 1);
      if (t) return t;
    }
  }
  return JSON.stringify(data).slice(0, MAX_AGENT_TEXT);
}

export const clip = (s: string) => (s.length > MAX_AGENT_TEXT ? `${s.slice(0, MAX_AGENT_TEXT)}\n[truncated]` : s);

/** Server-sent events: concatenate the data of each event (JSON events are returned parsed when possible). */
export function parseSse(text: string): unknown[] {
  const out: unknown[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") continue;
    try {
      out.push(JSON.parse(data));
    } catch {
      out.push(data);
    }
  }
  return out;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
