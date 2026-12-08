import { backoffMs, sleep, truncateBytes } from "../util.js";
import { LlmError, type ChatRequest, type ChatResponse, type LlmClient, type ToolCall } from "./types.js";

export interface LiteLlmOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  maxRetries?: number;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
}

/** OpenAI-compatible chat completions against a LiteLLM proxy. */
export class LiteLlmClient implements LlmClient {
  readonly name = "litellm";
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: LiteLlmOptions) {
    const base = opts.baseUrl.replace(/\/+$/, "");
    this.url = /\/v1$/.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages,
      temperature: req.temperature ?? 0.2,
    };
    if (req.maxTokens) body.max_tokens = req.maxTokens;
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools;
      body.tool_choice = req.toolChoice ?? "auto";
    }
    if (req.metadata) body.metadata = req.metadata;
    if (req.responseFormat) {
      body.response_format = {
        type: "json_schema",
        json_schema: { name: req.responseFormat.name, strict: true, schema: req.responseFormat.schema },
      };
    }

    let lastErr: LlmError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (req.signal?.aborted) throw new LlmError("LLM request aborted");
      const started = performance.now();
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const signal = req.signal ? AbortSignal.any([timeout, req.signal]) : timeout;
      let res: Response;
      try {
        res = await this.fetchImpl(this.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            authorization: `Bearer ${this.opts.apiKey}`,
          },
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        if (req.signal?.aborted) throw new LlmError("LLM request aborted");
        const isTimeout = (err as Error)?.name === "TimeoutError";
        lastErr = new LlmError(isTimeout ? `LLM request timed out after ${this.timeoutMs}ms` : `LLM network error: ${(err as Error).message}`, undefined, true);
        if (attempt < this.maxRetries) {
          await sleep(backoffMs(attempt, 1_000, 20_000));
          continue;
        }
        throw lastErr;
      }
      const text = await res.text();
      const latencyMs = Math.round(performance.now() - started);
      if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500;
        lastErr = new LlmError(`LLM HTTP ${res.status}: ${truncateBytes(text, 500)}`, res.status, retryable);
        if (retryable && attempt < this.maxRetries) {
          const ra = Number(res.headers.get("retry-after"));
          const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) + Math.random() * 250 : backoffMs(attempt, 1_000, 20_000);
          await sleep(wait);
          continue;
        }
        throw lastErr;
      }
      let data: Record<string, any>;
      try {
        data = JSON.parse(text);
      } catch {
        throw new LlmError("LLM returned invalid JSON");
      }
      const choice = data?.choices?.[0];
      if (!choice?.message) throw new LlmError("LLM response has no choices");
      const toolCalls: ToolCall[] | undefined = Array.isArray(choice.message.tool_calls)
        ? choice.message.tool_calls
            .filter((t: any) => t?.function?.name)
            .map((t: any, i: number) => ({
              id: String(t.id ?? `call_${i}`),
              type: "function" as const,
              function: {
                name: String(t.function.name),
                arguments: typeof t.function.arguments === "string" ? t.function.arguments : JSON.stringify(t.function.arguments ?? {}),
              },
            }))
        : undefined;
      return {
        message: {
          role: "assistant",
          content: typeof choice.message.content === "string" ? choice.message.content : null,
          ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finishReason: choice.finish_reason ?? null,
        usage: {
          inputTokens: Number(data.usage?.prompt_tokens ?? 0) || 0,
          outputTokens: Number(data.usage?.completion_tokens ?? 0) || 0,
        },
        latencyMs,
        model: String(data.model ?? req.model),
      };
    }
    throw lastErr ?? new LlmError("LLM request failed");
  }
}
