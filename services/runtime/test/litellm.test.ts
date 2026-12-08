import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { LiteLlmClient } from "../src/llm/litellm.js";
import { createLlmClient, FakeLlmClient } from "../src/llm/index.js";
import { loadConfig } from "../src/config.js";

let server: Server;
let url = "";
let requests: Array<{ path: string; headers: Record<string, unknown>; body: any }> = [];
let responder: (n: number) => { status: number; body: unknown; headers?: Record<string, string> };

beforeEach(async () => {
  requests = [];
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    requests.push({ path: req.url!, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") });
    const r = responder(requests.length);
    res.writeHead(r.status, { "content-type": "application/json", ...(r.headers ?? {}) });
    res.end(JSON.stringify(r.body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const ok = {
  model: "claude-sonnet-5-5",
  choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "web-search__search", arguments: '{"query":"x"}' } }] } }],
  usage: { prompt_tokens: 1234, completion_tokens: 56 },
};

describe("LiteLlmClient", () => {
  it("sends OpenAI-compatible request with tools, tool_choice and bearer auth; parses tool calls and usage", async () => {
    responder = () => ({ status: 200, body: ok });
    const c = new LiteLlmClient({ baseUrl: url, apiKey: "sk-test" });
    const tools = [{ type: "function" as const, function: { name: "web-search__search", description: "d", parameters: { type: "object", properties: { query: { type: "string" } } } } }];
    const res = await c.chat({ model: "claude-sonnet-5-5", messages: [{ role: "system", content: "s" }, { role: "user", content: "u" }], tools, toolChoice: "auto", purpose: "agent" });
    expect(requests[0]!.path).toBe("/v1/chat/completions");
    expect(requests[0]!.headers.authorization).toBe("Bearer sk-test");
    expect(requests[0]!.body).toMatchObject({ model: "claude-sonnet-5-5", tools, tool_choice: "auto", messages: [{ role: "system" }, { role: "user" }] });
    expect(requests[0]!.body.purpose).toBeUndefined();
    expect(res.message.tool_calls![0]!.function).toEqual({ name: "web-search__search", arguments: '{"query":"x"}' });
    expect(res.usage).toEqual({ inputTokens: 1234, outputTokens: 56 });
    expect(res.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("does not double /v1 and sends strict json_schema response_format", async () => {
    responder = () => ({ status: 200, body: { choices: [{ message: { content: "{}" } }], usage: {} } });
    const c = new LiteLlmClient({ baseUrl: `${url}/v1/`, apiKey: "k" });
    await c.chat({ model: "m", messages: [{ role: "user", content: "x" }], responseFormat: { name: "memory_extraction", schema: { type: "object" } } });
    expect(requests[0]!.path).toBe("/v1/chat/completions");
    expect(requests[0]!.body.response_format).toEqual({ type: "json_schema", json_schema: { name: "memory_extraction", strict: true, schema: { type: "object" } } });
    expect(requests[0]!.body.tools).toBeUndefined();
  });

  it("retries 429/5xx with backoff, then succeeds", async () => {
    responder = (n) => (n === 1 ? { status: 429, body: { error: "rate" }, headers: { "retry-after": "0" } } : n === 2 ? { status: 503, body: {} } : { status: 200, body: ok });
    const c = new LiteLlmClient({ baseUrl: url, apiKey: "k", maxRetries: 3 });
    const res = await c.chat({ model: "m", messages: [{ role: "user", content: "x" }] });
    expect(requests).toHaveLength(3);
    expect(res.usage.inputTokens).toBe(1234);
  }, 30_000);

  it("does not retry 4xx client errors", async () => {
    responder = () => ({ status: 400, body: { error: { message: "bad" } } });
    const c = new LiteLlmClient({ baseUrl: url, apiKey: "k", maxRetries: 3 });
    await expect(c.chat({ model: "m", messages: [{ role: "user", content: "x" }] })).rejects.toThrow(/400/);
    expect(requests).toHaveLength(1);
  });

  it("times out", async () => {
    responder = () => ({ status: 200, body: ok });
    server.removeAllListeners("request");
    server.on("request", () => undefined); // never respond
    const c = new LiteLlmClient({ baseUrl: url, apiKey: "k", timeoutMs: 100, maxRetries: 0 });
    await expect(c.chat({ model: "m", messages: [{ role: "user", content: "x" }] })).rejects.toThrow(/timed out/);
  });

  it("factory picks the fake client offline", () => {
    expect(createLlmClient(loadConfig({ LITELLM_BASE_URL: "" }))).toBeInstanceOf(FakeLlmClient);
    expect(createLlmClient(loadConfig({ LITELLM_BASE_URL: url, KZ_FAKE_LLM: "1" }))).toBeInstanceOf(FakeLlmClient);
    expect(createLlmClient(loadConfig({ LITELLM_BASE_URL: url, KZ_FAKE_LLM: "0" }))).toBeInstanceOf(LiteLlmClient);
  });
});
