/**
 * Loopback policy endpoint for the `pre_bash` hook (bin/handsfree-hook.mjs). The hook runs as a child of Freehand, sends
 * the command here and exits non-zero unless the verdict is "allow". Fails closed: if this server cannot be reached,
 * the hook blocks the command. Bearer token per run; only 127.0.0.1.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { classifyCommand, type PolicyContext, type Verdict } from "./policy.js";

export interface PolicyServer { url: string; token: string; checks: number; stop(): Promise<void> }

export interface PolicyHooks {
  ctx: PolicyContext;
  onVerdict(command: string, v: Verdict): Promise<string | void>;
}

const safeEq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export async function startPolicyServer(h: PolicyHooks): Promise<PolicyServer> {
  const token = randomBytes(24).toString("base64url");
  const sockets = new Set<import("node:net").Socket>();
  const out = { url: "", token, checks: 0 } as PolicyServer;
  const server: Server = createServer((req, res) => {
    const reply = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const host = String(req.headers.host ?? "").split(":")[0];
    if (host !== "127.0.0.1" && host !== "localhost") return reply(403, { error: "bad host" });
    const auth = String(req.headers.authorization ?? "");
    if (!auth.startsWith("Bearer ") || !safeEq(auth.slice(7), token)) return reply(401, { error: "unauthorized" });
    if (req.method !== "POST" || (req.url ?? "").split("?")[0] !== "/check") return reply(404, { error: "not found" });
    const chunks: Buffer[] = []; let size = 0;
    req.on("data", (c: Buffer) => { size += c.length; if (size <= 256 * 1024) chunks.push(c); });
    req.on("end", async () => {
      let command = "";
      try { const b = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { command?: unknown }; if (typeof b.command === "string") command = b.command; } catch { /* handled below */ }
      if (!command) return reply(400, { action: "deny", reason: "No command to check." });
      out.checks++;
      const v = classifyCommand(command, h.ctx);
      let note: string | void = undefined;
      try { note = await h.onVerdict(command, v); } catch { /* recording must not turn a verdict into an allow */ }
      if (v.action === "allow") return reply(200, { action: "allow" });
      if (v.action === "deny") return reply(200, { action: "deny", reason: v.reason });
      reply(200, { action: "ask", reason: `${v.reason} A human must approve this first${note ? ` (approval ${note})` : ""}. It was NOT run. Do not retry it or look for another way; carry on with work that does not depend on it and say in your final answer that it is waiting for approval.` });
    });
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  out.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/check`;
  out.stop = () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); });
  return out;
}
