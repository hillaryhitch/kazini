import type { RuntimeConfig } from "../config.js";
import { FakeLlmClient } from "./fake.js";
import { LiteLlmClient } from "./litellm.js";
import type { LlmClient } from "./types.js";

export * from "./types.js";
export { FakeLlmClient } from "./fake.js";
export { LiteLlmClient } from "./litellm.js";

export function createLlmClient(cfg: RuntimeConfig): LlmClient {
  if (cfg.fakeLlm) return new FakeLlmClient({ latencyMs: cfg.fakeLlmLatencyMs });
  return new LiteLlmClient({
    baseUrl: cfg.litellm.baseUrl,
    apiKey: cfg.litellm.apiKey,
    timeoutMs: cfg.litellm.timeoutMs,
    maxRetries: cfg.litellm.maxRetries,
  });
}
