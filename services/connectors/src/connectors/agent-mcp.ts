import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { boundAuthHeaders, clip, invokeSchema, parseSse, parseUrl, type Described } from "./lib/agent-source.js";
import { ALLOWED_HOSTS_FIELD } from "./lib/db.js";

interface Tool { name: string; description?: string; inputSchema?: { properties?: Record<string, { type?: string }>; required?: string[] } }
interface RpcMsg { id?: number | string; result?: any; error?: { code?: number; message?: string } }

/** Minimal MCP client for Streamable HTTP, built on the SSRF-safe HTTP client (the SDK's own fetch would bypass the egress policy). */
async function connect(ctx: ActionContext, url: URL, timeoutMs: number) {
  const a = boundAuthHeaders(ctx, url);
  let session: string | undefined;
  let seq = 0;
  const send = async (body: Record<string, unknown>, expectReply: boolean): Promise<RpcMsg | undefined> => {
    const r = await ctx.http.request<string>({
      method: "POST", url, followRedirects: false, serviceName: "MCP server", timeoutMs, responseType: "text", sensitiveHeaders: a.sensitive,
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...(session ? { "mcp-session-id": session, "mcp-protocol-version": "2025-03-26" } : {}), ...a.headers },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    });
    const sid = r.headers["mcp-session-id"];
    if (sid) session = sid;
    if (!expectReply) return undefined;
    const text = r.text();
    const msgs: RpcMsg[] = (r.headers["content-type"] ?? "").includes("text/event-stream") ? (parseSse(text) as RpcMsg[]) : [JSON.parse(text) as RpcMsg];
    const m = msgs.find((x) => x && typeof x === "object" && x.id === body.id) ?? msgs[msgs.length - 1];
    if (!m) throw new ConnectorError("upstream_error", "MCP server sent no response");
    if (m.error) throw new ConnectorError("upstream_error", `MCP error ${m.error.code ?? ""}: ${String(m.error.message ?? "failed").slice(0, 300)}`);
    return m;
  };
  const call = async (method: string, params: unknown) => (await send({ id: ++seq, method, params }, true))!.result;
  const init = await call("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "kazini", version: "1.0.0" } });
  await send({ method: "notifications/initialized" }, false).catch(() => undefined);
  const close = async () => {
    if (!session) return;
    await ctx.http.request({ method: "DELETE", url, headers: { "mcp-session-id": session, ...a.headers }, followRedirects: false, throwOnHttpError: false, serviceName: "MCP server" }).catch(() => undefined);
  };
  return { init, call, close };
}

export default defineConnector({
  key: "agent-mcp",
  name: "MCP server agent",
  category: "agent-source",
  icon: "🔌",
  description: "Use one tool of a remote MCP server (Streamable HTTP) as an agent. Used for imported agents.",
  auth: {
    type: "custom",
    optional: true,
    fields: [
      { key: "token", label: "Bearer token (optional)", secret: true, optional: true },
      { key: "headerName", label: "Header for the token (default Authorization: Bearer)", secret: false, optional: true },
      ALLOWED_HOSTS_FIELD,
    ],
  },
  actions: {
    describe: action<{ url: string }>(
      { name: "List tools", description: "Initialise the session and list the server's tools.", risk: "low", inputSchema: s.obj({ url: s.str("MCP endpoint URL", { minLength: 8 }) }, ["url"]) },
      async (ctx, i): Promise<Described> => {
        const c = await connect(ctx, parseUrl(i.url), 30_000);
        try {
          const list = (await c.call("tools/list", {})) as { tools?: Tool[] };
          const tools = (list.tools ?? []).slice(0, 50);
          return {
            protocol: "mcp", name: String(c.init?.serverInfo?.name ?? new URL(i.url).hostname), description: String(c.init?.instructions ?? "").slice(0, 500),
            skills: tools.map((t) => t.name), details: { tools: tools.map((t) => ({ name: t.name, description: (t.description ?? "").slice(0, 300), inputSchema: t.inputSchema ?? null })), protocolVersion: c.init?.protocolVersion ?? null },
          };
        } finally {
          await c.close();
        }
      },
    ),
    invoke: action<{ url: string; toolName: string; argumentKey?: string; task: string; context?: Record<string, unknown>; timeoutMs?: number }>(
      {
        name: "Call tool", description: "Call one MCP tool with the task as its text argument.", risk: "low",
        inputSchema: invokeSchema({ url: s.str("MCP endpoint URL", { minLength: 8 }), toolName: s.str("Tool to call", { minLength: 1 }), argumentKey: s.str("Argument that receives the task (default: the tool's first required string argument)") }, ["url", "toolName"]),
      },
      async (ctx, i) => {
        const c = await connect(ctx, parseUrl(i.url), i.timeoutMs ?? 60_000);
        try {
          const list = (await c.call("tools/list", {})) as { tools?: Tool[] };
          const tool = (list.tools ?? []).find((t) => t.name === i.toolName);
          if (!tool) throw new ConnectorError("invalid_input", `The server has no tool named "${i.toolName}"`);
          const props = tool.inputSchema?.properties ?? {};
          const key = i.argumentKey ?? (tool.inputSchema?.required ?? []).find((k) => props[k]?.type === "string") ?? Object.keys(props).find((k) => props[k]?.type === "string") ?? "input";
          const args: Record<string, unknown> = { [key]: i.task };
          if (i.context && "context" in props) args.context = i.context;
          const r = (await c.call("tools/call", { name: i.toolName, arguments: args })) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean; structuredContent?: unknown };
          const text = (r.content ?? []).filter((p) => p.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n") || (r.structuredContent ? JSON.stringify(r.structuredContent) : "");
          if (r.isError) throw new ConnectorError("upstream_error", `MCP tool reported an error: ${text.slice(0, 300)}`);
          return { text: clip(text), tool: i.toolName };
        } finally {
          await c.close();
        }
      },
    ),
  },
});
