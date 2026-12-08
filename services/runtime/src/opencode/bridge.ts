/**
 * The Kazini tool bridge: a loopback MCP server (Streamable HTTP, JSON-RPC over POST) scoped to ONE run.
 * It is how OpenCode reaches connectors, memory and artifacts, so those calls go through the same
 * credential vault, memory guard, approvals, trail and metering as native runs. OpenCode never receives a
 * connection secret. The bridge only listens on 127.0.0.1, requires the run's random bearer token, checks the
 * Host header (DNS rebinding) and dies with the run.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface BridgeTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call(args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }>;
}

export interface ToolBridge { url: string; token: string; calls: number; stop(): Promise<void> }

const MAX_BODY = 1024 * 1024;
const MAX_CALLS = 300;
const MAX_RESULT_CHARS = 60_000;

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function startToolBridge(tools: BridgeTool[], opts: { maxCalls?: number } = {}): Promise<ToolBridge> {
  const token = randomBytes(32).toString("base64url");
  const byName = new Map(tools.map((t) => [t.name, t]));
  const bridge = { url: "", token, calls: 0 } as ToolBridge;
  const maxCalls = opts.maxCalls ?? MAX_CALLS;
  const sockets = new Set<import("node:net").Socket>();

  const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

  async function rpc(m: { id?: unknown; method?: string; params?: Record<string, unknown> }): Promise<Record<string, unknown> | null> {
    const id = m.id;
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const err = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
    if (m.id === undefined) return null; // notification
    switch (m.method) {
      case "initialize": return ok({ protocolVersion: String(m.params?.protocolVersion ?? "2025-03-26"), capabilities: { tools: { listChanged: false } }, serverInfo: { name: "kazini-bridge", version: "1" } });
      case "ping": return ok({});
      case "tools/list": return ok({ tools: tools.map((t) => ({ name: t.name, description: t.description.slice(0, 1024), inputSchema: t.inputSchema })) });
      case "tools/call": {
        const name = String(m.params?.name ?? "");
        const tool = byName.get(name);
        if (!tool) return ok({ isError: true, content: [{ type: "text", text: `Tool "${name.slice(0, 80)}" is not available to you.` }] });
        if (bridge.calls >= maxCalls) return ok({ isError: true, content: [{ type: "text", text: "Tool call limit for this run reached." }] });
        bridge.calls++;
        const raw = m.params?.arguments;
        const args = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
        try {
          const r = await tool.call(args);
          return ok({ isError: Boolean(r.isError), content: [{ type: "text", text: r.text.length > MAX_RESULT_CHARS ? r.text.slice(0, MAX_RESULT_CHARS) + "…[truncated]" : r.text }] });
        } catch (e) {
          return ok({ isError: true, content: [{ type: "text", text: `Tool failed: ${e instanceof Error ? e.message.slice(0, 300) : "error"}` }] });
        }
      }
      default: return err(-32601, "Method not found");
    }
  }

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const host = String(req.headers.host ?? "").split(":")[0];
    if (host !== "127.0.0.1" && host !== "localhost") return json(res, 403, { error: "bad host" });
    const auth = String(req.headers.authorization ?? "");
    if (!auth.startsWith("Bearer ") || !safeEq(auth.slice(7), token)) return json(res, 401, { error: "unauthorized" });
    if ((req.url ?? "").split("?")[0] !== "/mcp") return json(res, 404, { error: "not found" });
    if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }); res.end(); return; }
    const chunks: Buffer[] = []; let size = 0; let tooBig = false;
    req.on("data", (c: Buffer) => { size += c.length; if (size > MAX_BODY) tooBig = true; else chunks.push(c); });
    req.on("end", async () => {
      if (tooBig) return json(res, 413, { error: "body too large" });
      let msg: unknown;
      try { msg = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
      if (Array.isArray(msg)) {
        const out = (await Promise.all(msg.map((x) => rpc(x as never)))).filter(Boolean);
        return out.length ? json(res, 200, out) : (res.writeHead(202), void res.end());
      }
      const out = await rpc(msg as never);
      if (!out) { res.writeHead(202); res.end(); return; }
      json(res, 200, out);
    });
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  bridge.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  bridge.stop = () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); });
  return bridge;
}
