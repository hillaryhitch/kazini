/**
 * Device hub: the server end of the outbound-only wss connection from Kazini Link (docs/DESKTOP-LINK.md section 5).
 * Handshake: bearer device token, then a signature over a server nonce with the device private key. After that the server
 * sends signed command frames and the device answers with signed result frames. No inbound port exists on the device.
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { WebSocketServer, type WebSocket } from "ws";
import type { FastifyInstance } from "fastify";
import {
  authMessage, keypairFromSeed, makeCommand, newNonce, sha256Hex, signObject, verifyBytes, verifyFrame, verifyObject, type CommandFrame, type Op, type ResultFrame,
} from "@kazini/link-core";
import { deviceSessions, devices } from "../db/schema.js";
import { AppError } from "./errors.js";

export interface DeviceInfo { home: string; os: string; appVersion: string; extension: boolean; nativeDialog: boolean }
interface Pending { resolve: (r: ResultFrame) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
interface Conn { ws: WebSocket; deviceId: string; orgId: string; ownerId: string; publicKey: string; info: DeviceInfo; pending: Map<string, Pending>; sessionId: string | null; window: number[] }

export const RATE_PER_MIN = 240;
export type PromptDecision = { promptId: string; decision: "approved" | "rejected"; scope?: "once" | "task" | "always" };

export class DeviceHub {
  private conns = new Map<string, Conn>();
  readonly keys: { publicKey: string; privateKey: string };
  /** Called when a device finishes the handshake (the queue worker uses it). */
  onConnected: (deviceId: string, orgId: string) => void = () => {};
  onPromptDecision: (deviceId: string, orgId: string, d: PromptDecision) => void = () => {};

  constructor(private readonly app: FastifyInstance) {
    const c = app.kz.config;
    this.keys = keypairFromSeed(c.DEVICE_SIGNING_SEED ?? c.SESSION_SECRET);
  }

  get publicKey() { return this.keys.publicKey; }
  online(deviceId: string) { return this.conns.has(deviceId); }
  info(deviceId: string): DeviceInfo | null { return this.conns.get(deviceId)?.info ?? null; }
  count() { return this.conns.size; }

  /** Drop the connection immediately (revoke, kill switch). */
  kick(deviceId: string, reason: string) {
    const c = this.conns.get(deviceId);
    if (!c) return;
    try { c.ws.close(4001, reason.slice(0, 100)); } catch { /* already closed */ }
    this.drop(c);
  }

  /** Send a signed command and wait for the device's signed result. */
  async send(p: { deviceId: string; grantVersion: number; op: Op; args?: Record<string, unknown>; runId?: string | null; hireId?: string | null; timeoutMs?: number }): Promise<ResultFrame> {
    const c = this.conns.get(p.deviceId);
    if (!c) throw new AppError(409, "device_offline", "The device is offline");
    const now = Date.now();
    c.window = c.window.filter((t) => now - t < 60_000);
    if (c.window.length >= RATE_PER_MIN) throw new AppError(429, "rate_limited", "Too many commands for this device; slow down");
    c.window.push(now);
    const cmd: CommandFrame = makeCommand({ deviceId: p.deviceId, runId: p.runId, hireId: p.hireId, op: p.op, args: p.args, grantVersion: p.grantVersion }, this.keys.privateKey, now);
    return new Promise<ResultFrame>((resolve, reject) => {
      const timer = setTimeout(() => { c.pending.delete(cmd.id); reject(new AppError(504, "device_timeout", "The device did not answer in time")); }, p.timeoutMs ?? 30_000);
      c.pending.set(cmd.id, { resolve, reject, timer });
      c.ws.send(JSON.stringify(cmd), (err) => { if (err) { clearTimeout(timer); c.pending.delete(cmd.id); reject(new AppError(409, "device_offline", "The device is offline")); } });
    });
  }

  /** Server-to-device frame that is not a command (prompt, notify, cancel). Signed with the server key. */
  push(deviceId: string, frame: Record<string, unknown>): boolean {
    const c = this.conns.get(deviceId);
    if (!c) return false;
    const f = { ...frame, id: randomUUID(), iat: Date.now() } as { sig?: string };
    c.ws.send(JSON.stringify(signObject(f, this.keys.privateKey)));
    return true;
  }

  private drop(c: Conn) {
    if (this.conns.get(c.deviceId) === c) this.conns.delete(c.deviceId);
    for (const p of c.pending.values()) { clearTimeout(p.timer); p.reject(new AppError(409, "device_offline", "The device disconnected")); }
    c.pending.clear();
    if (c.sessionId) {
      const sid = c.sessionId; c.sessionId = null;
      void this.app.kz.database.withOrg(c.orgId, (tx) => tx.update(deviceSessions).set({ disconnectedAt: new Date() }).where(eq(deviceSessions.id, sid))).catch(() => {});
    }
  }

  /** Attach to the HTTP server. Path /device/ws. */
  attach() {
    // Browsers cannot set headers on a WebSocket, so the Tier 0 pairing page sends the token as the subprotocol "kazini.<token>".
    const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024, handleProtocols: (protocols) => [...protocols].find((p) => p.startsWith("kazini.")) ?? false });
    this.app.server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (!(req.url ?? "").startsWith("/device/ws")) return;
      const auth = String(req.headers.authorization ?? "");
      const proto = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((x) => x.trim()).find((x) => x.startsWith("kazini."));
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : proto ? proto.slice(7) : "";
      if (!token) { socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); socket.destroy(); return; }
      void this.lookup(token).then((d) => {
        if (!d || d.status !== "active") { socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); socket.destroy(); return; }
        wss.handleUpgrade(req, socket, head, (ws) => this.session(ws, d, req.socket.remoteAddress ?? ""));
      }).catch(() => { socket.destroy(); });
    });
    this.app.addHook("onClose", async () => { for (const c of [...this.conns.values()]) this.kick(c.deviceId, "server shutting down"); wss.close(); });
  }

  private async lookup(token: string) {
    const rows = await this.app.kz.database.db.execute<{ id: string; org_id: string; owner_id: string; public_key: string; status: string }>(sql`select * from kz_device_lookup(${sha256Hex(token)})`);
    const r = rows[0];
    return r ? { id: r.id, orgId: r.org_id, ownerId: r.owner_id, publicKey: r.public_key, status: r.status } : null;
  }

  private session(ws: WebSocket, d: { id: string; orgId: string; ownerId: string; publicKey: string }, ip: string) {
    const nonce = newNonce();
    let conn: Conn | null = null;
    const deadline = setTimeout(() => { if (!conn) ws.close(4002, "handshake timeout"); }, 10_000);
    ws.send(JSON.stringify({ type: "hello", nonce, serverTime: Date.now(), serverPublicKey: this.keys.publicKey }));
    ws.on("message", (raw) => {
      let m: Record<string, any>;
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (!conn) {
        if (m.type !== "auth" || m.deviceId !== d.id || typeof m.sig !== "string" || !verifyBytes(authMessage(nonce), m.sig, d.publicKey)) { ws.close(4003, "authentication failed"); return; }
        clearTimeout(deadline);
        const info: DeviceInfo = { home: String(m.home ?? "").slice(0, 500), os: String(m.os ?? "").slice(0, 60), appVersion: String(m.appVersion ?? "").slice(0, 40), extension: !!m.extension, nativeDialog: m.nativeDialog !== false };
        conn = { ws, deviceId: d.id, orgId: d.orgId, ownerId: d.ownerId, publicKey: d.publicKey, info, pending: new Map(), sessionId: null, window: [] };
        const old = this.conns.get(d.id);
        if (old) this.kick(d.id, "replaced by a newer connection");
        this.conns.set(d.id, conn);
        void this.app.kz.database.withOrg(d.orgId, async (tx) => {
          const [s] = await tx.insert(deviceSessions).values({ orgId: d.orgId, deviceId: d.id, ip, appVersion: info.appVersion }).returning({ id: deviceSessions.id });
          conn!.sessionId = s!.id;
          await tx.update(devices).set({ lastSeenAt: new Date(), lastIp: ip, appVersion: info.appVersion, os: info.os || undefined }).where(eq(devices.id, d.id));
        }).then(() => { ws.send(JSON.stringify({ type: "ready" })); this.onConnected(d.id, d.orgId); }).catch((e) => { this.app.log.error({ err: e }, "device session start failed"); ws.close(1011, "error"); });
        return;
      }
      if (m.type === "result" && typeof m.id === "string") {
        const p = conn.pending.get(m.id);
        if (!p) return;
        if (!verifyFrame(m as ResultFrame, conn.publicKey)) { clearTimeout(p.timer); conn.pending.delete(m.id); p.reject(new AppError(502, "bad_device_signature", "The device result was not signed by the paired key")); return; }
        clearTimeout(p.timer); conn.pending.delete(m.id); p.resolve(m as ResultFrame);
      } else if (m.type === "prompt.reply") {
        if (!verifyObject(m, conn.publicKey)) return;
        if (typeof m.promptId === "string" && (m.decision === "approved" || m.decision === "rejected")) this.onPromptDecision(d.id, d.orgId, { promptId: m.promptId, decision: m.decision, scope: m.scope });
      } else if (m.type === "heartbeat") {
        void this.app.kz.database.withOrg(d.orgId, (tx) => tx.update(devices).set({ lastSeenAt: new Date() }).where(eq(devices.id, d.id))).catch(() => {});
      }
    });
    ws.on("close", () => { clearTimeout(deadline); if (conn) this.drop(conn); });
    ws.on("error", () => { /* close follows */ });
  }
}

const hubs = new WeakMap<FastifyInstance, DeviceHub>();
export function hubOf(app: FastifyInstance): DeviceHub {
  let h = hubs.get(app);
  if (!h) { h = new DeviceHub(app); hubs.set(app, h); }
  return h;
}
