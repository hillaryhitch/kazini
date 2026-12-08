import { createHmac } from "node:crypto";
import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import { boundAuthHeaders, clip, invokeSchema, parseUrl, pickText, type Described } from "./lib/agent-source.js";
import { ALLOWED_HOSTS_FIELD } from "./lib/db.js";

export default defineConnector({
  key: "agent-webhook",
  name: "HTTP webhook agent",
  category: "agent-source",
  icon: "🪝",
  description: "POST the task as JSON to a webhook and use its reply. Optional bearer token and HMAC signature. Used for imported agents.",
  auth: {
    type: "custom",
    optional: true,
    fields: [
      { key: "token", label: "Bearer token (optional)", secret: true, optional: true },
      { key: "headerName", label: "Header for the token (default Authorization: Bearer)", secret: false, optional: true },
      { key: "signingSecret", label: "HMAC signing secret (adds X-Kazini-Signature: sha256=…)", secret: true, optional: true },
      ALLOWED_HOSTS_FIELD,
    ],
  },
  actions: {
    describe: action<{ url: string }>(
      { name: "Test connection", description: "Send a ping and check for a 2xx reply.", risk: "low", inputSchema: s.obj({ url: s.str("Webhook URL", { minLength: 8 }) }, ["url"]) },
      async (ctx, i): Promise<Described> => {
        const u = parseUrl(i.url);
        const a = boundAuthHeaders(ctx, u);
        const body = JSON.stringify({ ping: true, source: "kazini" });
        const r = await ctx.http.request({ method: "POST", url: u, headers: { ...a.headers, ...sign(ctx, body) }, sensitiveHeaders: a.sensitive, followRedirects: false, body, serviceName: "Webhook agent", responseType: "auto" });
        return { protocol: "webhook", name: u.hostname, description: "HTTP webhook", skills: [], details: { status: r.status, host: u.host } };
      },
    ),
    invoke: action<{ url: string; task: string; context?: Record<string, unknown>; timeoutMs?: number }>(
      { name: "Send task", description: "POST {task, context} and return the reply text.", risk: "low", inputSchema: invokeSchema({ url: s.str("Webhook URL", { minLength: 8 }) }, ["url"]) },
      async (ctx, i) => {
        const u = parseUrl(i.url);
        const a = boundAuthHeaders(ctx, u);
        const body = JSON.stringify({ task: i.task, context: i.context ?? {}, source: "kazini" });
        const r = await ctx.http.request<unknown>({
          method: "POST", url: u, headers: { "content-type": "application/json", ...a.headers, ...sign(ctx, body) }, sensitiveHeaders: a.sensitive, followRedirects: false,
          body, serviceName: "Webhook agent", timeoutMs: i.timeoutMs ?? 60_000, responseType: "auto",
        });
        const text = pickText(r.data);
        if (!text.trim()) throw new ConnectorError("upstream_error", "The webhook replied with an empty body");
        return { text: clip(text), status: r.status };
      },
    ),
  },
});

function sign(ctx: Parameters<typeof boundAuthHeaders>[0], body: string): Record<string, string> {
  const secret = ctx.credential?.data.signingSecret;
  return secret ? { "x-kazini-signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}` } : {};
}
