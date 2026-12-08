import { action, defineConnector, s } from "../framework/define.js";

const BLOCKED = new Set(["set-cookie", "content-length", "transfer-encoding", "connection", "access-control-allow-origin"]);

export default defineConnector({
  key: "webhook-response",
  name: "Respond to Webhook",
  category: "core",
  icon: "🪝",
  description: "Shape the HTTP response returned to the caller of a webhook-triggered workflow.",
  auth: { type: "none", fields: [] },
  actions: {
    respond: action<{ statusCode?: number; headers?: Record<string, string>; body?: unknown; contentType?: string }>(
      {
        name: "Respond",
        description: "Return a status code, headers and body to the webhook caller (the api sends it).",
        risk: "low",
        inputSchema: s.obj({
          statusCode: s.int("HTTP status", { minimum: 200, maximum: 599, default: 200 }),
          headers: { type: "object", additionalProperties: { type: "string" } },
          contentType: s.str("Content type", { default: "application/json" }),
          body: s.any("Response body"),
        }),
      },
      async (_ctx, i) => {
        const headers = Object.fromEntries(
          Object.entries(i.headers ?? {})
            .filter(([k]) => !BLOCKED.has(k.toLowerCase()) && /^[A-Za-z0-9-]{1,64}$/.test(k))
            .map(([k, v]) => [k.toLowerCase(), v.replace(/[\r\n]/g, " ")]),
        );
        headers["content-type"] = i.contentType ?? "application/json";
        return { webhookResponse: { statusCode: i.statusCode ?? 200, headers, body: i.body ?? null } };
      },
    ),
  },
});
