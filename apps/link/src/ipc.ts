/**
 * Local bridge between the companion and the browser extension's native-messaging host.
 * It is a Unix domain socket (a named pipe on Windows) in the user's private state directory, never a TCP port, and the host must present a
 * random token that only the same user can read from config.json. Messages are newline-delimited JSON.
 */
import { createServer, connect, type Server, type Socket } from "node:net";
import { promises as fsp } from "node:fs";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { BrowserBridge } from "./companion.js";

const eq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class IpcBridge implements BrowserBridge {
  private server: Server | null = null;
  private host: Socket | null = null;
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  constructor(private readonly socketPath: string, private readonly token: string, private readonly timeoutMs = 30_000) {}

  async start() {
    if (process.platform !== "win32") await fsp.rm(this.socketPath, { force: true });
    this.server = createServer((sock) => this.accept(sock));
    await new Promise<void>((res, rej) => { this.server!.once("error", rej); this.server!.listen(this.socketPath, res); });
    if (process.platform !== "win32") await fsp.chmod(this.socketPath, 0o600);
  }
  async stop() { this.host?.destroy(); await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r())); for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error("closed")); } this.pending.clear(); }
  connected() { return !!this.host && !this.host.destroyed; }

  private accept(sock: Socket) {
    let authed = false; let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (d: string) => {
      buf += d;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m: { hello?: string; token?: string; id?: string; ok?: boolean; data?: unknown; error?: { message?: string } };
        try { m = JSON.parse(line); } catch { sock.destroy(); return; }
        if (!authed) {
          if (m.hello === "native-host" && typeof m.token === "string" && eq(m.token, this.token)) { authed = true; this.host?.destroy(); this.host = sock; sock.write(JSON.stringify({ ready: true }) + "\n"); continue; }
          sock.destroy(); return;
        }
        const p = m.id ? this.pending.get(m.id) : undefined;
        if (!p) continue;
        this.pending.delete(m.id!); clearTimeout(p.timer);
        m.ok ? p.resolve(m.data) : p.reject(new Error(m.error?.message ?? "The browser extension refused"));
      }
    });
    sock.on("close", () => { if (this.host === sock) this.host = null; });
    sock.on("error", () => sock.destroy());
  }

  call(op: string, args: Record<string, unknown>): Promise<unknown> {
    const host = this.host;
    if (!host || host.destroyed) return Promise.reject(new Error("The Kazini Link browser extension is not connected"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("The browser extension did not answer in time")); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      host.write(JSON.stringify({ id, op, args }) + "\n");
    });
  }
}

/** Chrome native messaging framing: 4-byte little-endian length, then UTF-8 JSON. */
export function encodeNative(msg: unknown): Buffer { const b = Buffer.from(JSON.stringify(msg)); const h = Buffer.alloc(4); h.writeUInt32LE(b.length); return Buffer.concat([h, b]); }
export function* decodeNative(state: { buf: Buffer }, chunk: Buffer): Generator<unknown> {
  state.buf = Buffer.concat([state.buf, chunk]);
  while (state.buf.length >= 4) {
    const n = state.buf.readUInt32LE(0);
    if (n > 1024 * 1024) throw new Error("native message too large");
    if (state.buf.length < 4 + n) return;
    const body = state.buf.subarray(4, 4 + n); state.buf = state.buf.subarray(4 + n);
    yield JSON.parse(body.toString("utf8"));
  }
}

/** Runs as the process Chrome launches. Relays between the extension (stdin/stdout) and the companion socket. */
export function runNativeHost(o: { socketPath: string; token: string; stdin?: NodeJS.ReadableStream; stdout?: NodeJS.WritableStream }): Promise<void> {
  const stdin = o.stdin ?? process.stdin; const stdout = o.stdout ?? process.stdout;
  return new Promise((resolve) => {
    const sock = connect(o.socketPath);
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify({ hello: "native-host", token: o.token }) + "\n"));
    let buf = "";
    sock.on("data", (d: string) => { buf += d; for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(line); if (!m.ready) stdout.write(encodeNative(m)); } catch { /* ignore */ } } });
    const st = { buf: Buffer.alloc(0) };
    stdin.on("data", (c: Buffer) => { try { for (const m of decodeNative(st, c)) sock.write(JSON.stringify(m) + "\n"); } catch { sock.destroy(); } });
    stdin.on("end", () => sock.destroy());
    sock.on("close", () => resolve());
    sock.on("error", () => resolve());
  });
}
