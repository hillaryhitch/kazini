import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signV4 } from "../src/connectors/lib/sigv4.js";
import { capture, setup } from "./helpers.js";

const none = undefined;
const bound = (extra: Record<string, string> = {}) => ({ type: "custom", data: { token: "agent-secret-token-1", allowedHosts: "agent.example.com", ...extra } });

describe("SigV4", () => {
  it("matches the AWS get-vanilla test vector", () => {
    const h = signV4({
      method: "GET", host: "example.amazonaws.com", path: "/", service: "service", region: "us-east-1", contentSha256Header: false,
      creds: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" }, now: new Date("2015-08-30T12:36:00Z"),
    });
    expect(h.authorization).toBe("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  });
});

describe("agent-webhook", () => {
  it("posts the task, signs the body, sends the bound token, and refuses other hosts", async () => {
    const { exec, mock } = await setup();
    const seen = capture(mock.get("https://agent.example.com"), { path: "/hook", method: "POST" }, 200, { result: "Done: 3 invoices" });
    const r = await exec({ connector: "agent-webhook", action: "invoke", input: { url: "https://agent.example.com/hook", task: "Total my invoices", context: { month: "May" } }, credential: bound({ signingSecret: "whsec_123456" }) });
    expect(r).toMatchObject({ ok: true, output: { text: "Done: 3 invoices" } });
    expect(seen[0]!.headers.authorization).toBe("Bearer agent-secret-token-1");
    expect(seen[0]!.headers["x-kazini-signature"]).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(seen[0]!.json()).toMatchObject({ task: "Total my invoices", context: { month: "May" } });
    expect(await exec({ connector: "agent-webhook", action: "invoke", input: { url: "https://evil.example.net/hook", task: "x" }, credential: bound() })).toMatchObject({ ok: false, code: "blocked" });
    expect(await exec({ connector: "agent-webhook", action: "invoke", input: { url: "https://agent.example.com/hook", task: "x" }, credential: { type: "custom", data: { token: "agent-secret-token-1" } } })).toMatchObject({ ok: false, code: "credential_mismatch" });
    expect(await exec({ connector: "agent-webhook", action: "invoke", input: { url: "https://internal.corp/hook", task: "x" }, credential: none })).toMatchObject({ ok: false, code: "blocked" });
  });
});

describe("agent-openai", () => {
  it("lists models and runs a chat completion", async () => {
    const { exec, mock } = await setup();
    const pool = mock.get("https://llm.example.com");
    capture(pool, { path: "/v1/models" }, 200, { data: [{ id: "my-agent" }, { id: "other" }] });
    const d = await exec({ connector: "agent-openai", action: "describe", input: { baseUrl: "https://llm.example.com/v1/" }, credential: bound({ allowedHosts: "llm.example.com" }) });
    expect(d).toMatchObject({ ok: true, output: { protocol: "openai", details: { models: ["my-agent", "other"] } } });
    const seen = capture(pool, { path: "/v1/chat/completions", method: "POST" }, 200, { choices: [{ message: { content: "Hello from the agent" } }], usage: { prompt_tokens: 4, completion_tokens: 5 } });
    const r = await exec({ connector: "agent-openai", action: "invoke", input: { baseUrl: "https://llm.example.com/v1", model: "my-agent", systemPrompt: "Be brief.", task: "Say hi" }, credential: bound({ allowedHosts: "llm.example.com" }) });
    expect(r).toMatchObject({ ok: true, output: { text: "Hello from the agent" } });
    expect(seen[0]!.json()).toMatchObject({ model: "my-agent", stream: false, messages: [{ role: "system" }, { role: "user", content: "Say hi" }] });
  });
});

describe("agent-a2a", () => {
  const card = { name: "Invoice Bot", description: "Reconciles invoices", url: "https://agent.example.com/a2a", version: "1.0", skills: [{ id: "recon", name: "Reconcile" }], capabilities: { streaming: false } };
  it("reads the card and sends message/send, polling a working task to completion", async () => {
    const { exec, mock } = await setup();
    const pool = mock.get("https://agent.example.com");
    capture(pool, { path: "/.well-known/agent-card.json" }, 200, card);
    const d = await exec({ connector: "agent-a2a", action: "describe", input: { cardUrl: "https://agent.example.com/.well-known/agent-card.json" }, credential: bound() });
    expect(d).toMatchObject({ ok: true, output: { protocol: "a2a", name: "Invoice Bot", skills: ["Reconcile"] } });
    capture(pool, { path: "/.well-known/agent-card.json" }, 200, card);
    const calls: any[] = [];
    pool.intercept({ path: "/a2a", method: "POST" }).reply((o) => { calls.push(JSON.parse(String(o.body))); return { statusCode: 200, data: JSON.stringify({ jsonrpc: "2.0", id: "1", result: { kind: "task", id: "t1", status: { state: "working" } } }), responseOptions: { headers: { "content-type": "application/json" } } }; });
    pool.intercept({ path: "/a2a", method: "POST" }).reply((o) => { calls.push(JSON.parse(String(o.body))); return { statusCode: 200, data: JSON.stringify({ jsonrpc: "2.0", id: "2", result: { kind: "task", id: "t1", status: { state: "completed" }, artifacts: [{ parts: [{ kind: "text", text: "Matched 12 of 12" }] }] } }), responseOptions: { headers: { "content-type": "application/json" } } }; });
    const r = await exec({ connector: "agent-a2a", action: "invoke", input: { cardUrl: "https://agent.example.com/.well-known/agent-card.json", task: "Reconcile May" }, credential: bound() });
    expect(r).toMatchObject({ ok: true, output: { text: "Matched 12 of 12", state: "completed" } });
    expect(calls[0]).toMatchObject({ jsonrpc: "2.0", method: "message/send", params: { message: { role: "user", parts: [{ kind: "text", text: "Reconcile May" }] } } });
    expect(calls[1]).toMatchObject({ method: "tasks/get", params: { id: "t1" } });
  });

  it("rejects a URL that is not an agent card", async () => {
    const { exec, mock } = await setup();
    capture(mock.get("https://agent.example.com"), { path: "/x" }, 200, { hello: "world" });
    expect(await exec({ connector: "agent-a2a", action: "describe", input: { cardUrl: "https://agent.example.com/x" }, credential: bound() })).toMatchObject({ ok: false, code: "upstream_error" });
  });
});

describe("agent-mcp", () => {
  it("initialises a session, lists tools, calls one with the task, and reads SSE replies", async () => {
    const { exec, mock } = await setup();
    const pool = mock.get("https://mcp.example.com");
    const bodies: any[] = [];
    const reply = (obj: unknown, headers: Record<string, string> = { "content-type": "application/json" }) => (o: any) => {
      bodies.push({ body: o.body ? JSON.parse(String(o.body)) : null, headers: o.headers });
      return { statusCode: 200, data: typeof obj === "string" ? obj : JSON.stringify(obj), responseOptions: { headers } };
    };
    const tools = [{ name: "ask", description: "Ask", inputSchema: { properties: { question: { type: "string" } }, required: ["question"] } }];
    // describe: initialize, initialized, tools/list, DELETE
    pool.intercept({ path: "/mcp", method: "POST" }).reply(reply({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26", serverInfo: { name: "Docs MCP" } } }, { "content-type": "application/json", "mcp-session-id": "sess-1" }));
    pool.intercept({ path: "/mcp", method: "POST" }).reply(reply("", { "content-type": "text/plain" }));
    pool.intercept({ path: "/mcp", method: "POST" }).reply(reply({ jsonrpc: "2.0", id: 2, result: { tools } }));
    pool.intercept({ path: "/mcp", method: "DELETE" }).reply(200, "");
    const d = await exec({ connector: "agent-mcp", action: "describe", input: { url: "https://mcp.example.com/mcp" }, credential: bound({ allowedHosts: "mcp.example.com" }) });
    expect(d).toMatchObject({ ok: true, output: { protocol: "mcp", name: "Docs MCP", skills: ["ask"] } });
    // invoke: SSE-framed replies
    const sse = (obj: unknown) => `event: message\ndata: ${JSON.stringify(obj)}\n\n`;
    pool.intercept({ path: "/mcp", method: "POST" }).reply(reply(sse({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26", serverInfo: { name: "Docs MCP" } } }), { "content-type": "text/event-stream", "mcp-session-id": "sess-2" }));
    pool.intercept({ path: "/mcp", method: "POST" }).reply(reply("", { "content-type": "text/plain" }));
    pool.intercept({ path: "/mcp", method: "POST" }).reply(reply(sse({ jsonrpc: "2.0", id: 2, result: { tools } }), { "content-type": "text/event-stream" }));
    pool.intercept({ path: "/mcp", method: "POST" }).reply(reply(sse({ jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "The answer is 42" }] } }), { "content-type": "text/event-stream" }));
    pool.intercept({ path: "/mcp", method: "DELETE" }).reply(200, "");
    bodies.length = 0;
    const r = await exec({ connector: "agent-mcp", action: "invoke", input: { url: "https://mcp.example.com/mcp", toolName: "ask", task: "What is the answer?" }, credential: bound({ allowedHosts: "mcp.example.com" }) });
    expect(r).toMatchObject({ ok: true, output: { text: "The answer is 42", tool: "ask" } });
    const call = bodies.find((b) => b.body?.method === "tools/call");
    expect(call.body.params).toEqual({ name: "ask", arguments: { question: "What is the answer?" } });
    expect(String(JSON.stringify(call.headers).toLowerCase())).toContain("sess-2");
  });
});

describe("agent-agentcore", () => {
  const arn = "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/my_agent-AbC123";
  const awsCred = { type: "custom", data: { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret-key-value-123456", sessionToken: "tok-session-1234567" } };
  it("signs InvokeAgentRuntime with SigV4 and returns the reply", async () => {
    const { exec, mock } = await setup();
    const seen = capture(mock.get("https://bedrock-agentcore.us-east-1.amazonaws.com"), { path: (p) => p.startsWith(`/runtimes/${encodeURIComponent(arn)}/invocations`), method: "POST" }, 200, { response: "Quarter closed" });
    const r = await exec({ connector: "agent-agentcore", action: "invoke", input: { agentRuntimeArn: arn, task: "Close the quarter" }, credential: awsCred });
    expect(r).toMatchObject({ ok: true, output: { text: "Quarter closed" } });
    expect(seen[0]!.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/\d{8}\/us-east-1\/bedrock-agentcore\/aws4_request, SignedHeaders=.*host.*x-amz-date.*, Signature=[0-9a-f]{64}$/);
    expect(seen[0]!.headers["x-amz-security-token"]).toBe("tok-session-1234567");
    expect(seen[0]!.headers["x-amzn-bedrock-agentcore-runtime-session-id"]!.length).toBeGreaterThanOrEqual(33);
    expect(seen[0]!.json()).toEqual({ prompt: "Close the quarter" });
    expect(seen[0]!.body).not.toContain("secret-key-value");
  });
  it("describe reads the runtime from the control plane; bad ARNs are refused", async () => {
    const { exec, mock } = await setup();
    capture(mock.get("https://bedrock-agentcore-control.us-east-1.amazonaws.com"), { path: "/runtimes/my_agent-AbC123/" }, 200, { agentRuntimeName: "my_agent", status: "READY", description: "Closes books" });
    expect(await exec({ connector: "agent-agentcore", action: "describe", input: { agentRuntimeArn: arn }, credential: awsCred })).toMatchObject({ ok: true, output: { protocol: "agentcore", name: "my_agent", details: { status: "READY" } } });
    expect(await exec({ connector: "agent-agentcore", action: "describe", input: { agentRuntimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/../../evil" }, credential: awsCred })).toMatchObject({ ok: false, code: "invalid_input" });
  });
});

describe("agent-copilot-studio", () => {
  it("gets a token, opens a conversation, posts the message and collects bot replies", async () => {
    const { exec, mock } = await setup();
    capture(mock.get("https://env.api.powerplatform.com"), { path: "/powervirtualagents/botsbyschema/cr_bot/directline/token?api-version=2022-03-01-preview" }, 200, { token: "dl-token-123" });
    const dl = mock.get("https://directline.botframework.com");
    capture(dl, { path: "/v3/directline/conversations", method: "POST" }, 201, { conversationId: "conv-1", token: "dl-conv-token" });
    const posted = capture(dl, { path: "/v3/directline/conversations/conv-1/activities", method: "POST" }, 200, { id: "a1" });
    capture(dl, { path: "/v3/directline/conversations/conv-1/activities" }, 200, { activities: [{ type: "message", from: { id: "kazini-user" }, text: "hi" }, { type: "message", from: { id: "bot", role: "bot" }, text: "Leave approved." }], watermark: "2" });
    capture(dl, { path: "/v3/directline/conversations/conv-1/activities?watermark=2" }, 200, { activities: [], watermark: "2" });
    const r = await exec({ connector: "agent-copilot-studio", action: "invoke", input: { task: "Approve leave for Amina" }, credential: { type: "custom", data: { tokenEndpoint: "https://env.api.powerplatform.com/powervirtualagents/botsbyschema/cr_bot/directline/token?api-version=2022-03-01-preview" } } });
    expect(r).toMatchObject({ ok: true, output: { text: "Leave approved.", conversationId: "conv-1" } });
    expect(posted[0]!.headers.authorization).toBe("Bearer dl-conv-token");
    expect(posted[0]!.json()).toMatchObject({ type: "message", text: "Approve leave for Amina" });
  });
  it("refuses token endpoints and Direct Line bases outside Microsoft hosts", async () => {
    const { exec } = await setup();
    expect(await exec({ connector: "agent-copilot-studio", action: "invoke", input: { task: "x" }, credential: { type: "custom", data: { tokenEndpoint: "https://evil.example.net/token" } } })).toMatchObject({ ok: false, code: "blocked" });
    expect(await exec({ connector: "agent-copilot-studio", action: "invoke", input: { task: "x" }, credential: { type: "custom", data: { directLineSecret: "secret-abcdef", directLineBase: "https://evil.example.net" } } })).toMatchObject({ ok: false, code: "blocked" });
  });
});

describe("agent-vertex", () => {
  const resource = "projects/my-proj-123/locations/us-central1/reasoningEngines/1234567890";
  it("queries the reasoning engine with a service-account token", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const sa = JSON.stringify({ client_email: "svc@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "my-proj-123" });
    const { exec, mock } = await setup();
    capture(mock.get("https://oauth2.googleapis.com"), { path: "/token", method: "POST" }, 200, { access_token: "ya29.vx" });
    const seen = capture(mock.get("https://us-central1-aiplatform.googleapis.com"), { path: `/v1/${resource}:query`, method: "POST" }, 200, { output: { output: "Forecast ready" } });
    const r = await exec({ connector: "agent-vertex", action: "invoke", input: { resource, task: "Forecast Q3" }, credential: { type: "custom", data: { serviceAccountJson: sa } } });
    expect(r).toMatchObject({ ok: true, output: { text: "Forecast ready" } });
    expect(seen[0]!.headers.authorization).toBe("Bearer ya29.vx");
    expect(seen[0]!.json()).toEqual({ classMethod: "query", input: { input: "Forecast Q3" } });
    expect(await exec({ connector: "agent-vertex", action: "invoke", input: { resource: "projects/p/locations/us/reasoningEngines/../x", task: "x" }, credential: { type: "custom", data: { accessToken: "t" } } })).toMatchObject({ ok: false, code: "invalid_input" });
  });
});

describe("agent-agentspace (against a fake Discovery Engine; not verified against a live tenant)", () => {
  const engine = "projects/my-proj-123/locations/global/collections/default_collection/engines/sales-app_1700000000";
  const sa = () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    return JSON.stringify({ client_email: "svc@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "my-proj-123" });
  };
  const chunks = [
    { answer: { replies: [{ groundedContent: { content: { text: "Thinking about the pipeline", thought: true } } }] } },
    { answer: { replies: [{ groundedContent: { content: { text: "Pipeline is " } } }] } },
    { answer: { replies: [{ groundedContent: { content: { text: "KES 14m, 3 deals at risk." } } }] } },
  ];

  it("asks the assistant with a service-account token, selects an agent, and keeps only the answer text (not the thoughts)", async () => {
    const { exec, mock } = await setup();
    capture(mock.get("https://oauth2.googleapis.com"), { path: "/token", method: "POST" }, 200, { access_token: "ya29.as" });
    const seen = capture(mock.get("https://discoveryengine.googleapis.com"), { path: `/v1alpha/${engine}/assistants/default_assistant:streamAssist`, method: "POST" }, 200, chunks);
    const r = await exec({ connector: "agent-agentspace", action: "invoke", input: { engine, agentId: "forecaster", task: "Summarise the pipeline", context: { quarter: "Q3" } }, credential: { type: "custom", data: { serviceAccountJson: sa() } } });
    expect(r).toMatchObject({ ok: true, output: { text: "Pipeline is KES 14m, 3 deals at risk." } });
    expect(seen[0]!.headers.authorization).toBe("Bearer ya29.as");
    expect(seen[0]!.json()).toMatchObject({ query: { text: expect.stringContaining("Summarise the pipeline") }, agentsSpec: { agentSpecs: [{ agentId: "forecaster" }] } });
    expect(seen[0]!.json().query.text).toContain('"quarter":"Q3"');
  });

  it("reads the app for the connection test, uses the regional host, and rejects malformed names and empty answers", async () => {
    const { exec, mock } = await setup();
    capture(mock.get("https://eu-discoveryengine.googleapis.com"), { path: `/v1alpha/projects/my-proj-123/locations/eu/collections/default_collection/engines/e1`, method: "GET" }, 200, { displayName: "Sales app", description: "Gemini Enterprise" });
    const d = await exec({ connector: "agent-agentspace", action: "describe", input: { engine: "projects/my-proj-123/locations/eu/collections/default_collection/engines/e1" }, credential: { type: "custom", data: { accessToken: "t" } } });
    expect(d).toMatchObject({ ok: true, output: { protocol: "agentspace", name: "Sales app" } });
    expect(await exec({ connector: "agent-agentspace", action: "invoke", input: { engine: "projects/p/locations/global/collections/c/engines/../x", task: "x" }, credential: { type: "custom", data: { accessToken: "t" } } })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await exec({ connector: "agent-agentspace", action: "invoke", input: { engine, agentId: "a/b", task: "x" }, credential: { type: "custom", data: { accessToken: "t" } } })).toMatchObject({ ok: false, code: "invalid_input" });
    capture(mock.get("https://discoveryengine.googleapis.com"), { path: `/v1alpha/${engine}/assistants/default_assistant:streamAssist`, method: "POST" }, 200, [{ answer: { replies: [] } }]);
    expect(await exec({ connector: "agent-agentspace", action: "invoke", input: { engine, task: "x" }, credential: { type: "custom", data: { accessToken: "t" } } })).toMatchObject({ ok: false, code: "upstream_error" });
  });
});
