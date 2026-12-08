/**
 * MCP (Model Context Protocol) client over Streamable HTTP.
 * Every request goes through HttpClient.fetch, so SSRF rules apply to serverUrl; redirects refused.
 * A fresh session is opened per call and always closed.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { ConnectorError } from "../framework/errors.js";
import type { HttpClient } from "../http/client.js";

const FORBIDDEN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "upgrade", "cookie", "mcp-session-id", "mcp-protocol-version"]);

export const McpListToolsRequest = z.object({
  serverUrl: z.string().url().max(2048),
  headers: z.record(z.string(), z.string().max(8192)).optional(),
  timeoutMs: z.number().int().min(1000).max(120_000).optional(),
});
export const McpCallRequest = McpListToolsRequest.extend({
  tool: z.string().min(1).max(256),
  args: z.record(z.string(), z.unknown()).default({}),
});

export interface McpTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** Suggested risk: low only when the server declares readOnlyHint. */
  risk: "low" | "high";
}

function cleanHeaders(h: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h ?? {})) {
    const key = k.toLowerCase();
    if (FORBIDDEN_HEADERS.has(key) || !/^[a-z0-9-]{1,64}$/.test(key)) throw new ConnectorError("invalid_input", `Header ${k} is not allowed`);
    if (/[\r\n]/.test(v)) throw new ConnectorError("invalid_input", `Header ${k} has an invalid value`);
    out[key] = v;
  }
  return out;
}

async function withClient<T>(http: HttpClient, serverUrl: string, headers: Record<string, string> | undefined, timeoutMs: number, fn: (c: Client) => Promise<T>): Promise<T> {
  const url = new URL(serverUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ConnectorError("blocked", "MCP serverUrl must be http(s)");
  await http.policy.checkUrl(url);
  const deadline = AbortSignal.timeout(timeoutMs);
  const fetchWithDeadline = (input: string | URL | Request, init?: RequestInit) =>
    http.fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: cleanHeaders(headers) },
    fetch: fetchWithDeadline as never,
    reconnectionOptions: { maxReconnectionDelay: 1000, initialReconnectionDelay: 200, reconnectionDelayGrowFactor: 1.5, maxRetries: 0 },
  });
  const client = new Client({ name: "kazini-connectors", version: "0.1.0" }, { capabilities: {} });
  const opts = { timeout: timeoutMs, signal: deadline };
  try {
    await client.connect(transport, opts);
    return await fn(client);
  } catch (e) {
    throw mapMcpError(e);
  } finally {
    await transport.terminateSession().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}

function mapMcpError(e: unknown): ConnectorError {
  if (e instanceof ConnectorError) return e;
  let c: unknown = e;
  for (let i = 0; i < 4 && c; i++) {
    if (c instanceof ConnectorError) return c;
    c = (c as { cause?: unknown }).cause;
  }
  const err = e as { name?: string; code?: number; message?: string };
  if (err.name === "TimeoutError" || err.name === "AbortError" || err.code === -32001) return new ConnectorError("timeout", "MCP server timed out");
  const msg = (err.message ?? "MCP request failed").replace(/\s+/g, " ").slice(0, 300);
  return new ConnectorError("upstream_error", `MCP error: ${msg}`);
}

export async function mcpListTools(http: HttpClient, req: z.infer<typeof McpListToolsRequest>): Promise<{ tools: McpTool[]; serverInfo?: unknown }> {
  const timeoutMs = req.timeoutMs ?? 30_000;
  return withClient(http, req.serverUrl, req.headers, timeoutMs, async (client) => {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await client.listTools(cursor ? { cursor } : undefined, { timeout: timeoutMs });
      for (const t of r.tools) {
        const ann = (t.annotations ?? undefined) as Record<string, unknown> | undefined;
        tools.push({
          name: t.name,
          title: t.title,
          description: t.description ?? "",
          inputSchema: (t.inputSchema ?? { type: "object" }) as Record<string, unknown>,
          outputSchema: t.outputSchema as Record<string, unknown> | undefined,
          annotations: ann,
          risk: ann?.readOnlyHint === true ? "low" : "high",
        });
        if (tools.length >= 500) break;
      }
      cursor = r.nextCursor;
      if (!cursor || tools.length >= 500) break;
    }
    return { tools, serverInfo: client.getServerVersion() };
  });
}

export async function mcpCallTool(http: HttpClient, req: z.infer<typeof McpCallRequest>): Promise<{ content: unknown[]; structuredContent?: unknown; isError: boolean }> {
  const timeoutMs = req.timeoutMs ?? 60_000;
  return withClient(http, req.serverUrl, req.headers, timeoutMs, async (client) => {
    const r = await client.callTool({ name: req.tool, arguments: req.args }, undefined, { timeout: timeoutMs });
    return {
      content: Array.isArray(r.content) ? r.content : [],
      ...(r.structuredContent !== undefined ? { structuredContent: r.structuredContent } : {}),
      isError: Boolean(r.isError),
    };
  });
}
