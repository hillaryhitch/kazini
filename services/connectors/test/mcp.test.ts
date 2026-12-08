import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { setup } from "./helpers.js";

let server: Server;
let url: string;
let lastAuth: string | undefined;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    lastAuth = req.headers.authorization;
    if (req.url === "/redirect") {
      res.writeHead(307, { location: "http://169.254.169.254/" }).end();
      return;
    }
    const mcp = new McpServer({ name: "test-mcp", version: "1.0.0" });
    mcp.registerTool("add", { description: "Add two numbers", inputSchema: { a: z.number(), b: z.number() }, annotations: { readOnlyHint: true } }, async ({ a, b }) => ({
      content: [{ type: "text", text: String(a + b) }],
    }));
    mcp.registerTool("delete_everything", { description: "Dangerous", inputSchema: {} }, async () => ({ content: [{ type: "text", text: "nope" }], isError: true }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

async function mcpSetup(allow = true) {
  const s = await setup(allow ? { CONNECTOR_ALLOW_PRIVATE_HOSTS: "127.0.0.1" } : {});
  s.mock.enableNetConnect(/127\.0\.0\.1/);
  return s;
}

describe("MCP client", () => {
  it("lists tools with risk derived from annotations and forwards headers", async () => {
    const { call } = await mcpSetup();
    const r = (await call("POST", "/mcp/list-tools", { serverUrl: `${url}/mcp`, headers: { Authorization: "Bearer mcp-token" } })).json();
    expect(r.ok).toBe(true);
    const tools = Object.fromEntries(r.output.tools.map((t: any) => [t.name, t]));
    expect(tools.add).toMatchObject({ description: "Add two numbers", risk: "low" });
    expect(tools.add.inputSchema.properties).toHaveProperty("a");
    expect(tools.delete_everything.risk).toBe("high");
    expect(lastAuth).toBe("Bearer mcp-token");
  });

  it("calls a tool", async () => {
    const { call } = await mcpSetup();
    const r = (await call("POST", "/mcp/call", { serverUrl: `${url}/mcp`, tool: "add", args: { a: 2, b: 40 } })).json();
    expect(r).toMatchObject({ ok: true, output: { content: [{ type: "text", text: "42" }], isError: false } });
  });

  it("applies SSRF rules to serverUrl and refuses redirects", async () => {
    const strict = await mcpSetup(false);
    expect((await strict.call("POST", "/mcp/list-tools", { serverUrl: `${url}/mcp` })).json()).toMatchObject({ ok: false, code: "blocked" });
    expect((await strict.call("POST", "/mcp/list-tools", { serverUrl: "http://169.254.169.254/mcp" })).json()).toMatchObject({ ok: false, code: "blocked" });
    const allowed = await mcpSetup();
    const r = (await allowed.call("POST", "/mcp/list-tools", { serverUrl: `${url}/redirect` })).json();
    expect(r.ok).toBe(false);
    expect((await allowed.call("POST", "/mcp/call", { serverUrl: `${url}/mcp`, tool: "add", headers: { Host: "x" } })).json()).toMatchObject({ ok: false, code: "invalid_input" });
    expect((await allowed.call("POST", "/mcp/call", { serverUrl: "not a url", tool: "x" })).json()).toMatchObject({ ok: false, code: "invalid_request" });
  });
});
