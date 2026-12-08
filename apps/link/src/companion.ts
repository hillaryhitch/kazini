/**
 * The Kazini Link companion core. The companion is the authority on its own machine: it verifies every command
 * (signature, device binding, expiry, nonce, grant version), then enforces permission switches, folder grants,
 * the built-in deny-list, symlink-safe paths, local confirmation for dangerous operations and the kill switch.
 * Nothing here listens on a port for the network; the only connection is the outbound wss to Kazini.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { promises as fsp, type Stats } from "node:fs";
import { dirname } from "node:path";
import { WebSocket } from "ws";
import {
  CommandVerifier, authMessage, authorizePath, commandAllowed, isDenied, normalizePath, signBytes, signFrame, signObject, verifyObject, DEFAULT_COMMAND_ALLOW,
  type CommandFrame, type FolderGrant, type PathEnv, type ResultFrame, type Right,
} from "@kazini/link-core";

export interface PromptRequest { promptId: string; kind: string; detail: Record<string, unknown> }
/** Native dialog. Real implementations: osascript (macOS), zenity or kdialog (Linux), PowerShell (Windows). */
export interface Prompter { ask(p: PromptRequest): Promise<{ decision: "approved" | "rejected"; scope: "once" | "task" | "always" }> }
export interface Notifier { notify(title: string, body: string): void }
export interface BrowserBridge { call(op: string, args: Record<string, unknown>): Promise<unknown>; connected(): boolean }
export interface Screen { capture(): Promise<Buffer>; input?(args: Record<string, unknown>): Promise<unknown> }

export interface CompanionOptions {
  apiBase: string; wsUrl: string; deviceId: string; token: string; privateKey: string; serverPublicKey: string;
  home: string; os: string; version: string;
  prompter: Prompter; notifier?: Notifier; browser?: BrowserBridge; screen?: Screen;
  /** Kinds that need this machine's own dialog even when the web app approved them. */
  localConfirmKinds?: string[];
  /** Checked before every command: the kill switch file. Return true to stop. */
  killSwitch?: () => boolean | Promise<boolean>;
  tlsPinSha256?: string;
  onLog?: (line: string) => void;
  chunkBytes?: number;
}

interface State { grants: FolderGrant[]; perms: { filesSync: boolean; machineControl: boolean; screenControl: boolean }; killed: boolean; commandAllow: string[] }
type Fail = { code: string; message: string };
class OpError extends Error { constructor(readonly code: string, message: string) { super(message); } }

const MAX_READ = 20 * 1024 * 1024;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export class Companion {
  private ws: WebSocket | null = null;
  private verifier: CommandVerifier;
  private state: State = { grants: [], perms: { filesSync: false, machineControl: false, screenControl: false }, killed: true, commandAllow: DEFAULT_COMMAND_ALLOW };
  /** Prompts the person approved in a native dialog on this machine. */
  private localApproved = new Map<string, { kind: string; scope: string; at: number }>();
  /** Prompts approved elsewhere (web app) and relayed by the server; enough for kinds that do not need local confirmation. */
  private relayApproved = new Set<string>();
  private seenServerFrames = new Set<string>();
  private stopped = false;
  private backoff = 1000;
  readonly env: PathEnv;

  constructor(private readonly o: CompanionOptions) {
    this.verifier = new CommandVerifier({ deviceId: o.deviceId, serverPublicKey: o.serverPublicKey });
    this.env = { home: o.home, caseInsensitive: /win|darwin|mac/i.test(o.os) };
  }
  private log(s: string) { this.o.onLog?.(s); }
  get currentState(): State { return this.state; }
  get connected() { return this.ws?.readyState === WebSocket.OPEN; }

  // ------------------------------------------------------------------ connection
  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }
  stop() { this.stopped = true; this.ws?.close(); }

  private connect(): Promise<void> {
    return new Promise((resolve) => {
      const headers = { authorization: `Bearer ${this.o.token}` };
      const agentOpts: Record<string, unknown> = {};
      if (this.o.tlsPinSha256) {
        const want = this.o.tlsPinSha256.toLowerCase().replace(/:/g, "");
        agentOpts.checkServerIdentity = (_h: string, cert: { fingerprint256?: string }) => (cert.fingerprint256?.toLowerCase().replace(/:/g, "") === want ? undefined : new Error("TLS certificate does not match the pinned fingerprint"));
      }
      const ws = new WebSocket(this.o.wsUrl, { headers, ...agentOpts });
      this.ws = ws;
      let ready = false;
      ws.on("message", (raw) => {
        let m: any;
        try { m = JSON.parse(String(raw)); } catch { return; }
        if (m.type === "hello") {
          if (m.serverPublicKey && m.serverPublicKey !== this.o.serverPublicKey) { this.log("server key does not match the key pinned at pairing; disconnecting"); ws.close(4010, "server key mismatch"); return; }
          ws.send(JSON.stringify({ type: "auth", deviceId: this.o.deviceId, sig: signBytes(authMessage(m.nonce), this.o.privateKey), home: this.o.home, os: this.o.os, appVersion: this.o.version, extension: !!this.o.browser?.connected(), nativeDialog: true }));
        } else if (m.type === "ready") { ready = true; this.backoff = 1000; this.log("connected"); resolve(); }
        else if (m.type === "cmd") void this.onCommand(m as CommandFrame);
        else if (m.type === "prompt" || m.type === "prompt.cancel" || m.type === "notify") void this.onServerFrame(m);
      });
      ws.on("close", () => {
        if (!ready) resolve();
        if (this.stopped) return;
        const wait = this.backoff; this.backoff = Math.min(this.backoff * 2, 60_000);
        setTimeout(() => { if (!this.stopped) void this.connect(); }, wait).unref();
      });
      ws.on("error", (e) => this.log(`connection error: ${e.message}`));
      const hb = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "heartbeat" })); }, 20_000);
      hb.unref(); ws.on("close", () => clearInterval(hb));
    });
  }

  private async onServerFrame(m: any) {
    if (!verifyObject(m, this.o.serverPublicKey)) return this.log("ignored an unsigned server frame");
    if (typeof m.iat !== "number" || Math.abs(Date.now() - m.iat) > 120_000 || this.seenServerFrames.has(m.id)) return;
    this.seenServerFrames.add(m.id);
    if (this.seenServerFrames.size > 2000) this.seenServerFrames.clear();
    if (m.type === "notify") this.o.notifier?.notify(String(m.title ?? "Kazini"), String(m.body ?? ""));
    else if (m.type === "prompt.cancel") { if (m.decision === "approved") this.relayApproved.add(String(m.promptId)); }
    else if (m.type === "prompt") {
      if (await this.isKilled()) return;
      const r = await this.o.prompter.ask({ promptId: m.promptId, kind: m.kind, detail: m.detail ?? {} });
      if (r.decision === "approved") this.localApproved.set(m.promptId, { kind: m.kind, scope: r.scope, at: Date.now() });
      this.send(signObject({ type: "prompt.reply", promptId: m.promptId, decision: r.decision, scope: r.scope } as { sig?: string }, this.o.privateKey));
    }
  }
  private send(o: unknown) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(o)); }

  private async isKilled() { return this.state.killed || !!(await this.o.killSwitch?.()); }

  // ------------------------------------------------------------------ commands
  async onCommand(cmd: CommandFrame): Promise<ResultFrame> {
    const reply = (r: Omit<ResultFrame, "type" | "id" | "sig">) => { const f = signFrame<ResultFrame>({ type: "result", id: cmd.id, ...r }, this.o.privateKey); this.send(f); return f; };
    const v = this.verifier.verify(cmd);
    if (!v.ok) { this.log(`refused command: ${v.error}`); return reply({ ok: false, error: { code: v.error, message: `The command was refused (${v.error})` } }); }
    try {
      const data = await this.run(cmd);
      return reply({ ok: true, data });
    } catch (e) {
      if (e instanceof OpError) return reply({ ok: false, error: { code: e.code, message: e.message } satisfies Fail });
      this.log(`command failed: ${(e as Error).message}`);
      return reply({ ok: false, error: { code: "device_error", message: "The command failed on the device" } });
    }
  }

  private async run(cmd: CommandFrame): Promise<unknown> {
    const a = cmd.args as Record<string, any>;
    // State and control commands first: they are what lets the person (through the server) change or stop things.
    if (cmd.op === "ping") return { pong: true, killed: this.state.killed };
    if (cmd.op === "grants.set") {
      this.state = { grants: Array.isArray(a.grants) ? a.grants : [], perms: { filesSync: !!a.perms?.filesSync, machineControl: !!a.perms?.machineControl, screenControl: !!a.perms?.screenControl }, killed: !!a.killed, commandAllow: Array.isArray(a.commandAllow) ? a.commandAllow : DEFAULT_COMMAND_ALLOW };
      return { applied: true, killed: this.state.killed };
    }
    if (cmd.op === "kill") { this.state.killed = true; return { killed: true }; }
    if (cmd.op === "perm.set" || cmd.op === "notify") return { ok: true };
    if (await this.isKilled()) throw new OpError("killed", "The kill switch is on");
    const p = this.state.perms;
    const writeBack = a.writeBack === true;
    const need = (cond: boolean, why: string) => { if (!cond) throw new OpError("permission_off", why); };
    switch (cmd.op) {
      case "fs.read": need(p.machineControl || p.filesSync, "Both permissions are off"); return this.fsRead(a);
      case "fs.write": need(p.machineControl || (p.filesSync && writeBack), 'Writing needs "Work on my machine remotely", or an approved write-back'); return this.fsWrite(a);
      case "sync.push": need(p.filesSync, '"Download and work on our server" is off'); return this.syncPush(a);
      case "fs.list": need(p.machineControl, '"Work on my machine remotely" is off'); return this.fsList(a);
      case "fs.search": need(p.machineControl, '"Work on my machine remotely" is off'); return this.fsSearch(a);
      case "fs.hash": need(p.machineControl, '"Work on my machine remotely" is off'); return this.fsHash(a);
      case "fs.mkdir": need(p.machineControl, '"Work on my machine remotely" is off'); return this.fsMkdir(a);
      case "fs.move": need(p.machineControl, '"Work on my machine remotely" is off'); return this.fsMove(a);
      case "fs.delete": need(p.machineControl, '"Work on my machine remotely" is off'); return this.fsDelete(a);
      case "cmd.run": need(p.machineControl, '"Work on my machine remotely" is off'); return this.cmdRun(a);
      case "browser.tabs": case "browser.read": case "browser.fill": case "browser.download":
        need(p.machineControl, '"Work on my machine remotely" is off');
        if (!this.o.browser?.connected()) throw new OpError("no_extension", "The Kazini Link browser extension is not connected");
        return this.o.browser.call(cmd.op, a);
      case "screen.capture":
        need(p.machineControl && p.screenControl, "Screen control is off"); this.requireLocal("screen", a.promptId);
        if (!this.o.screen) throw new OpError("not_supported", "Screen capture is not available on this computer");
        return { pngBase64: (await this.o.screen.capture()).toString("base64") };
      case "screen.input":
        need(p.machineControl && p.screenControl, "Screen control is off"); this.requireLocal("keyboard", a.promptId);
        if (!this.o.screen?.input) throw new OpError("not_supported", "Keyboard and mouse control is not available on this computer");
        return this.o.screen.input(a);
      default: throw new OpError("unknown_op", "Unknown operation");
    }
  }

  /** Local confirmation: the person clicked Allow in a dialog on this computer for exactly this prompt and kind. */
  private requireLocal(kind: string, promptId: unknown) {
    const need = (this.o.localConfirmKinds ?? ["delete", "command", "screen", "keyboard"]).includes(kind);
    const id = String(promptId ?? "");
    const l = this.localApproved.get(id);
    if (l && l.kind === kind) { if (l.scope === "once") this.localApproved.delete(id); return; }
    if (!need && this.relayApproved.has(id)) return;
    throw new OpError("needs_local_confirmation", `Confirm "${kind}" in the Kazini Link dialog on this computer first`);
  }

  // ------------------------------------------------------------------ files
  private async auth(path: unknown, right: Right): Promise<string> {
    if (typeof path !== "string") throw new OpError("invalid_input", "path is required");
    const d = await authorizePath(this.state.grants, path, right, this.env, (p) => fsp.realpath(p));
    if (!d.ok) throw new OpError(d.reason === "deny-list" ? "deny_list" : d.reason === "symlink-escape" ? "symlink_escape" : "not_granted", d.detail);
    return d.path;
  }
  private async statOrNull(p: string): Promise<Stats | null> { try { return await fsp.lstat(p); } catch { return null; } }

  private async fsRead(a: any) {
    const p = await this.auth(a.path, "read");
    const st = await this.statOrNull(p);
    if (!st) throw new OpError("not_found", "File not found");
    if (!st.isFile()) throw new OpError("not_a_file", "Not a regular file");
    const max = Math.min(Number(a.maxBytes) || MAX_READ, MAX_READ);
    if (st.size > max) throw new OpError("too_large", `File is ${st.size} bytes; the limit is ${max}`);
    const buf = await fsp.readFile(p);
    return { contentBase64: buf.toString("base64"), size: buf.length, sha256: sha(buf), mtime: st.mtime.toISOString() };
  }
  private async fsWrite(a: any) {
    const p = await this.auth(a.path, "write");
    if (typeof a.contentBase64 !== "string") throw new OpError("invalid_input", "contentBase64 is required");
    const data = Buffer.from(a.contentBase64, "base64");
    const st = await this.statOrNull(p);
    if (st && !st.isFile()) throw new OpError("not_a_file", "Not a regular file");
    if (st) {
      const cur = sha(await fsp.readFile(p));
      if (typeof a.ifSha === "string" && a.ifSha !== cur) throw new OpError("changed", "The file changed on this computer; it was not overwritten");
      if (!a.overwrite && a.ifSha === undefined) throw new OpError("exists", "The file exists; pass overwrite to replace it");
      if (a.ifSha === "") throw new OpError("changed", "The file already exists; it was not overwritten");
    } else if (typeof a.ifSha === "string" && a.ifSha !== "") throw new OpError("changed", "The file no longer exists");
    if (a.mkdirp) await fsp.mkdir(dirname(p), { recursive: true });
    // Re-check after creating directories (a race could have swapped one for a symlink).
    await this.auth(p, "write");
    const tmp = `${p}.kazini-${randomUUID().slice(0, 8)}.tmp`;
    await fsp.writeFile(tmp, data, { flag: "wx", mode: 0o600 });
    try { await fsp.rename(tmp, p); } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
    return { path: p, size: data.length, sha256: sha(data), created: !st };
  }
  private async fsList(a: any) {
    const p = await this.auth(a.path, "read");
    let names: string[];
    try { names = await fsp.readdir(p); } catch { throw new OpError("not_found", "Folder not found"); }
    const out: Array<{ name: string; type: string; size: number; mtime: string }> = [];
    for (const n of names.slice(0, 2000)) {
      if (isDenied(`${p}/${n}`, this.env)) continue;
      const st = await this.statOrNull(`${p}/${n}`);
      if (st) out.push({ name: n, type: st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : "file", size: st.size, mtime: st.mtime.toISOString() });
    }
    return { path: p, entries: out };
  }
  private async fsHash(a: any) { const r = await this.fsRead({ ...a, maxBytes: MAX_READ }); return { sha256: r.sha256, size: r.size }; }
  private async fsMkdir(a: any) { const p = await this.auth(a.path, "write"); await fsp.mkdir(p, { recursive: true }); await this.auth(p, "write"); return { path: p }; }
  private async fsMove(a: any) {
    const from = await this.auth(a.from, "write"), to = await this.auth(a.to, "write");
    const dst = await this.statOrNull(to);
    if (dst && !a.overwrite) throw new OpError("exists", "The destination exists");
    await fsp.mkdir(dirname(to), { recursive: true });
    await this.auth(to, "write");
    await fsp.rename(from, to);
    return { from, to };
  }
  private async fsDelete(a: any) {
    const p = await this.auth(a.path, "delete");
    this.requireLocal("delete", a.promptId);
    const st = await this.statOrNull(p);
    if (!st) throw new OpError("not_found", "Not found");
    if (st.isDirectory()) await fsp.rmdir(p); else await fsp.unlink(p);
    return { deleted: p };
  }
  private async fsSearch(a: any) {
    const root = await this.auth(a.path, "read");
    const q = String(a.query ?? "").toLowerCase();
    if (!q) throw new OpError("invalid_input", "query is required");
    const hits: Array<{ path: string; line: number; text: string }> = [];
    const max = Math.min(Number(a.maxResults) || 50, 200);
    let seen = 0;
    const walk = async (dir: string): Promise<void> => {
      for (const n of await fsp.readdir(dir).catch(() => [] as string[])) {
        if (hits.length >= max || seen > 5000) return;
        const full = `${dir}/${n}`;
        if (isDenied(full, this.env)) continue;
        const st = await this.statOrNull(full);
        if (!st || st.isSymbolicLink()) continue;
        if (st.isDirectory()) await walk(full);
        else if (st.isFile() && st.size < 1_000_000) {
          seen++;
          const buf = await fsp.readFile(full).catch(() => null);
          if (!buf || buf.includes(0)) continue;
          buf.toString("utf8").split("\n").forEach((l, i) => { if (hits.length < max && l.toLowerCase().includes(q)) hits.push({ path: full, line: i + 1, text: l.slice(0, 200) }); });
        }
      }
    };
    await walk(root);
    return { hits };
  }

  // ------------------------------------------------------------------ commands
  private async cmdRun(a: any) {
    const cwd = await this.auth(a.cwd, "read");
    const command = String(a.command ?? "");
    const allowed = commandAllowed(command, this.state.commandAllow);
    if (!allowed) this.requireLocal("command", a.promptId);
    const timeout = Math.min(Number(a.timeoutMs) || 30_000, 120_000);
    return new Promise((resolve, reject) => {
      const parts = command.trim().split(/\s+/);
      const child = allowed ? spawn(parts[0]!, parts.slice(1), { cwd, env: { PATH: process.env.PATH ?? "" }, shell: false }) : spawn(command, { cwd, env: { PATH: process.env.PATH ?? "" }, shell: true });
      let out = "", err = "";
      const cap = (s: string, d: Buffer) => (s.length < 1_000_000 ? s + d.toString("utf8") : s);
      child.stdout.on("data", (d) => { out = cap(out, d); });
      child.stderr.on("data", (d) => { err = cap(err, d); });
      const t = setTimeout(() => { child.kill("SIGKILL"); }, timeout);
      child.on("error", (e) => { clearTimeout(t); reject(new OpError("spawn_failed", e.message)); });
      child.on("close", (code) => { clearTimeout(t); resolve({ exitCode: code ?? -1, stdout: out, stderr: err }); });
    });
  }

  // ------------------------------------------------------------------ sync (chunked, resumable)
  private async syncPush(a: any) {
    const p = await this.auth(a.path, "read");
    const buf = await fsp.readFile(p).catch(() => { throw new OpError("not_found", "File not found"); });
    const max = Number(a.maxBytes) || 10 * 1024 * 1024;
    if (buf.length > max) throw new OpError("too_large", `The file is ${buf.length} bytes; the server limit is ${max}`);
    const digest = sha(buf);
    const url = `${this.o.apiBase.replace(/\/+$/, "")}/v1/devices/${this.o.deviceId}/sync/files`;
    const headers = { authorization: `Bearer ${this.o.token}`, "content-type": "application/octet-stream" };
    const q = (offset: number) => `?path=${encodeURIComponent(p)}&offset=${offset}&total=${buf.length}&sha=${digest}`;
    const chunk = this.o.chunkBytes ?? 1024 * 1024;
    // Resume from what the server already has.
    let offset = 0;
    const head = await fetch(`${url}?path=${encodeURIComponent(p)}`, { method: "HEAD", headers }).catch(() => null);
    const got = Number(head?.headers.get("x-kz-received") ?? 0);
    if (got > 0 && got < buf.length) offset = got;
    let last: any = null;
    let throttled = 0;
    do {
      const end = Math.min(offset + chunk, buf.length);
      const res = await fetch(url + q(offset), { method: "PUT", headers, body: buf.subarray(offset, end) });
      const body: any = await res.json().catch(() => ({}));
      if (res.status === 409 && typeof body.received === "number") { offset = body.received; continue; }
      if (res.status === 429 && body?.error?.code === "rate_limited" && throttled++ < 200) {
        // The server is slowing transfers down (bandwidth cap): wait as told, then carry on from the same offset.
        const wait = Math.min(60, Math.max(1, Number(res.headers.get("retry-after")) || 1));
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      if (!res.ok) throw new OpError(body?.error?.code ?? "upload_failed", body?.error?.message ?? `Upload failed (${res.status})`);
      last = body; offset = end;
    } while (offset < buf.length || !last?.complete);
    return { sha256: digest, size: buf.length };
  }
}
