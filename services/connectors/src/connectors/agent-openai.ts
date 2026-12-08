import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import { boundAuthHeaders, clip, invokeSchema, parseUrl, type Described } from "./lib/agent-source.js";
import { ALLOWED_HOSTS_FIELD } from "./lib/db.js";

const base = (raw: string) => parseUrl(raw.replace(/\/+$/, ""), "baseUrl");

export default defineConnector({
  key: "agent-openai",
  name: "OpenAI-compatible agent",
  category: "agent-source",
  icon: "🧩",
  description: "Call an external OpenAI-compatible /chat/completions endpoint as an agent (not the platform gateway). Used for imported agents.",
  auth: {
    type: "custom",
    optional: true,
    fields: [
      { key: "token", label: "API key", secret: true, optional: true },
      { key: "headerName", label: "Header for the key (default Authorization: Bearer)", secret: false, optional: true },
      ALLOWED_HOSTS_FIELD,
    ],
  },
  actions: {
    describe: action<{ baseUrl: string }>(
      { name: "List models", description: "GET /models to test the connection.", risk: "low", inputSchema: s.obj({ baseUrl: s.str("Base URL, e.g. https://host/v1", { minLength: 8 }) }, ["baseUrl"]) },
      async (ctx, i): Promise<Described> => {
        const b = base(i.baseUrl);
        const u = new URL(`${b.href.replace(/\/+$/, "")}/models`);
        const a = boundAuthHeaders(ctx, u);
        const r = await ctx.http.request<{ data?: Array<{ id?: string }> }>({ url: u, headers: a.headers, sensitiveHeaders: a.sensitive, followRedirects: false, serviceName: "OpenAI-compatible agent" });
        const models = (r.data?.data ?? []).map((m) => m.id ?? "").filter(Boolean).slice(0, 30);
        return { protocol: "openai", name: b.hostname, description: "OpenAI-compatible endpoint", skills: [], details: { models, host: b.host } };
      },
    ),
    invoke: action<{ baseUrl: string; model: string; systemPrompt?: string; task: string; context?: Record<string, unknown>; timeoutMs?: number }>(
      {
        name: "Chat completion", description: "POST /chat/completions with the task as the user message.", risk: "low",
        inputSchema: invokeSchema({ baseUrl: s.str("Base URL", { minLength: 8 }), model: s.str("Model id", { minLength: 1 }), systemPrompt: s.str("Optional system prompt", { maxLength: 20000 }) }, ["baseUrl", "model"]),
      },
      async (ctx, i) => {
        const b = base(i.baseUrl);
        const u = new URL(`${b.href.replace(/\/+$/, "")}/chat/completions`);
        const a = boundAuthHeaders(ctx, u);
        const user = i.context && Object.keys(i.context).length ? `${i.task}\n\nContext: ${JSON.stringify(i.context).slice(0, 20_000)}` : i.task;
        const r = await ctx.http.request<{ choices?: Array<{ message?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } }>({
          method: "POST", url: u, headers: a.headers, sensitiveHeaders: a.sensitive, followRedirects: false, serviceName: "OpenAI-compatible agent", timeoutMs: i.timeoutMs ?? 60_000,
          json: { model: i.model, stream: false, messages: [...(i.systemPrompt ? [{ role: "system", content: i.systemPrompt }] : []), { role: "user", content: user }] },
        });
        const text = r.data?.choices?.[0]?.message?.content;
        if (typeof text !== "string" || !text.trim()) throw new ConnectorError("upstream_error", "The endpoint returned no completion text");
        return { text: clip(text), usage: r.data.usage ?? null };
      },
    ),
  },
});
