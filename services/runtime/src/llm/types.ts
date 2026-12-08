/** OpenAI-compatible chat types (LiteLLM speaks this dialect for every provider). */

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export type ToolChoice = "auto" | "none" | "required" | { type: "function"; function: { name: string } };

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDef[];
  toolChoice?: ToolChoice;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /** Free-form metadata forwarded to LiteLLM (tags, run id) for tracing/spend. No secrets. */
  metadata?: Record<string, string>;
  /** Strict JSON output (OpenAI `response_format: json_schema`). */
  responseFormat?: { name: string; schema: Record<string, unknown> };
  /** What the call is for; lets the fake LLM script responses. Not sent to the provider. */
  purpose?: "agent" | "compaction" | "memory_extraction";
}

export interface ChatResponse {
  message: { role: "assistant"; content: string | null; tool_calls?: ToolCall[] };
  finishReason: string | null;
  usage: { inputTokens: number; outputTokens: number };
  latencyMs: number;
  model: string;
}

export interface LlmClient {
  readonly name: string;
  chat(req: ChatRequest): Promise<ChatResponse>;
}

export class LlmError extends Error {
  constructor(message: string, readonly status?: number, readonly retryable = false) {
    super(message);
    this.name = "LlmError";
  }
}
