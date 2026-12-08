import { createHash } from "node:crypto";
import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { compact } from "./lib/util.js";

function endpoint(ctx: ActionContext, path: string): string {
  const base = ctx.config.litellmBaseUrl;
  if (!base) throw new ConnectorError("not_configured", "LLM gateway is not configured (LITELLM_BASE_URL unset)");
  const b = base.replace(/\/+$/, "");
  return `${b}${b.endsWith("/v1") ? "" : "/v1"}${path}`;
}

function headers(ctx: ActionContext) {
  return ctx.config.litellmApiKey ? { authorization: `Bearer ${ctx.config.litellmApiKey}` } : {};
}

const message = s.obj(
  { role: s.str("Role", { enum: ["system", "user", "assistant"] }), content: s.str("Text content", { maxLength: 400000 }) },
  ["role", "content"],
);

export default defineConnector({
  key: "openai-compatible",
  name: "LLM (via LiteLLM)",
  category: "ai",
  icon: "🧠",
  description: "Chat completions and embeddings through the platform's LiteLLM gateway (OpenAI-compatible). Usage is metered by the platform.",
  auth: { type: "none", fields: [] },
  actions: {
    chat_completion: action<{ messages: Array<{ role: string; content: string }>; model?: string; temperature?: number; maxTokens?: number; jsonMode?: boolean }>(
      {
        name: "Chat completion",
        description: "Generate a reply for a list of messages.",
        risk: "low",
        inputSchema: s.obj(
          {
            messages: s.arr(message, "Conversation", { minItems: 1, maxItems: 200 }),
            model: s.str("Model alias (defaults to LITELLM_MODEL)"),
            temperature: s.num("Sampling temperature", { minimum: 0, maximum: 2 }),
            maxTokens: s.int("Max output tokens", { minimum: 1, maximum: 64000, default: 1024 }),
            jsonMode: s.bool("Ask for a JSON object response", { default: false }),
          },
          ["messages"],
        ),
      },
      async (ctx, i) => {
        const model = i.model ?? ctx.config.litellmModel;
        if (ctx.config.fakeLlm) {
          const last = i.messages[i.messages.length - 1]?.content ?? "";
          const digest = createHash("sha256").update(last).digest("hex").slice(0, 8);
          const content = i.jsonMode ? JSON.stringify({ fake: true, echo: last.slice(0, 200) }) : `[fake-llm ${digest}] ${last.slice(0, 200)}`;
          return { content, model: `fake:${model}`, finishReason: "stop", usage: { inputTokens: Math.ceil(last.length / 4), outputTokens: Math.ceil(content.length / 4) } };
        }
        const r = await (ctx.llmHttp ?? ctx.http).request<{ choices?: Array<{ message?: { content?: string }; finish_reason?: string }>; model?: string; usage?: { prompt_tokens?: number; completion_tokens?: number } }>({
          method: "POST",
          url: endpoint(ctx, "/chat/completions"),
          headers: headers(ctx),
          json: compact({ model, messages: i.messages, temperature: i.temperature, max_tokens: i.maxTokens ?? 1024, response_format: i.jsonMode ? { type: "json_object" } : undefined }),
          timeoutMs: 120_000,
          serviceName: "LLM gateway",
        });
        const c = r.data.choices?.[0];
        return { content: c?.message?.content ?? "", model: r.data.model ?? model, finishReason: c?.finish_reason ?? null, usage: { inputTokens: r.data.usage?.prompt_tokens ?? 0, outputTokens: r.data.usage?.completion_tokens ?? 0 } };
      },
    ),
    embeddings: action<{ input: string[]; model?: string; dimensions?: number }>(
      {
        name: "Embeddings",
        description: "Embed texts into vectors.",
        risk: "low",
        inputSchema: s.obj(
          { input: s.arr(s.str(undefined, { maxLength: 50000 }), "Texts", { minItems: 1, maxItems: 256 }), model: s.str("Embedding model", { default: "text-embedding-3-small" }), dimensions: s.int("Dimensions", { minimum: 8, maximum: 4096 }) },
          ["input"],
        ),
      },
      async (ctx, i) => {
        if (ctx.config.fakeLlm) {
          const dims = i.dimensions ?? 64;
          return {
            model: "fake",
            embeddings: i.input.map((t) => {
              const h = createHash("sha512").update(t).digest();
              return Array.from({ length: dims }, (_, k) => (h[k % h.length]! / 255) * 2 - 1);
            }),
          };
        }
        const r = await (ctx.llmHttp ?? ctx.http).request<{ data?: Array<{ embedding: number[]; index: number }>; model?: string }>({
          method: "POST",
          url: endpoint(ctx, "/embeddings"),
          headers: headers(ctx),
          json: compact({ model: i.model ?? "text-embedding-3-small", input: i.input, dimensions: i.dimensions }),
          serviceName: "LLM gateway",
        });
        const data = [...(r.data.data ?? [])].sort((a, b) => a.index - b.index);
        return { model: r.data.model ?? i.model, embeddings: data.map((d) => d.embedding) };
      },
    ),
  },
});
