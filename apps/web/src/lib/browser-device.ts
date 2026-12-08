/**
 * Tier 0 of Desktop Link (docs/DESKTOP-LINK.md): the pairing tab acts as a device, with no install.
 * It can only reach folders the person picked in this tab (File System Access API) and only while the tab is open.
 * It speaks the same signed protocol as the Kazini Link companion: Ed25519 (WebCrypto) command verification, nonce and
 * expiry checks, signed results. Deleting, running commands and screen control are not available in the browser.
 */

export interface FileLike { size: number; lastModified: number; arrayBuffer(): Promise<ArrayBuffer> }
export interface FileHandleLike { kind: "file"; name: string; getFile(): Promise<FileLike>; createWritable(): Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void> }> }
export interface DirHandleLike {
  kind: "directory"; name: string;
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<DirHandleLike>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FileHandleLike>;
  entries(): AsyncIterable<[string, DirHandleLike | FileHandleLike]>;
}
export interface BrowserRoot { handle: DirHandleLike; writable: boolean }

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}
const b64 = (b: ArrayBuffer | Uint8Array) => { const u = b instanceof Uint8Array ? b : new Uint8Array(b); let s = ""; for (const x of u) s += String.fromCharCode(x); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (u: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", u as BufferSource));
const enc = new TextEncoder();

export class BrowserKeys {
  private constructor(readonly publicKeyB64: string, private readonly priv: CryptoKey) {}
  static async create(): Promise<BrowserKeys> {
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" } as never, false, ["sign", "verify"])) as CryptoKeyPair;
    return new BrowserKeys(b64(await crypto.subtle.exportKey("spki", kp.publicKey)), kp.privateKey);
  }
  async sign(message: string): Promise<string> { return b64(await crypto.subtle.sign({ name: "Ed25519" } as never, this.priv, enc.encode(message))); }
}
async function verifyEd25519(pubB64: string, message: string, sigB64: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("spki", unb64(pubB64) as BufferSource, { name: "Ed25519" } as never, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" } as never, key, unb64(sigB64) as BufferSource, enc.encode(message));
  } catch { return false; }
}

interface Grant { path: string; read: boolean; write: boolean; delete: boolean; expiresAt?: string | null }
class OpError extends Error { constructor(readonly code: string, message: string) { super(message); } }

export interface BrowserDeviceOptions {
  apiBase: string; wsUrl: string; deviceId: string; token: string; keys: BrowserKeys; serverPublicKey: string; roots: Map<string, BrowserRoot>;
  onEvent?: (e: { type: "connected" | "disconnected" | "command" | "refused" | "notify"; detail?: string }) => void;
  WebSocketImpl?: typeof WebSocket; fetchImpl?: typeof fetch; chunkBytes?: number;
}

/** Virtual paths look like /FolderName/sub/file.txt; FolderName is the name of a folder the person picked. */
export function normalizeVirtual(p: unknown): string[] | null {
  if (typeof p !== "string" || !p.startsWith("/") || p.includes("\0") || p.length > 4096) return null;
  const out: string[] = [];
  for (const seg of p.replace(/\\/g, "/").split("/")) { if (!seg || seg === ".") continue; if (seg === "..") { out.pop(); continue; } out.push(seg); }
  return out;
}

export class BrowserDevice {
  private ws: WebSocket | null = null;
  private seen = new Map<string, number>();
  private maxGrantVersion = 0;
  state: { grants: Grant[]; perms: { filesSync: boolean; machineControl: boolean }; killed: boolean } = { grants: [], perms: { filesSync: false, machineControl: false }, killed: true };
  constructor(private readonly o: BrowserDeviceOptions) {}
  get connected() { return this.ws?.readyState === 1; }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const WS = this.o.WebSocketImpl ?? WebSocket;
      const ws = new WS(this.o.wsUrl, [`kazini.${this.o.token}`]);
      this.ws = ws;
      ws.onmessage = async (ev) => {
        let m: any; try { m = JSON.parse(String(ev.data)); } catch { return; }
        if (m.type === "hello") {
          if (m.serverPublicKey && m.serverPublicKey !== this.o.serverPublicKey) { ws.close(4010); return reject(new Error("The server key does not match the one pinned at pairing")); }
          const sig = await this.o.keys.sign(`kazini-link-auth|${m.nonce}`);
          ws.send(JSON.stringify({ type: "auth", deviceId: this.o.deviceId, sig, home: "/", os: "browser", appVersion: "web", extension: false, nativeDialog: false }));
        } else if (m.type === "ready") { this.o.onEvent?.({ type: "connected" }); resolve(); }
        else if (m.type === "cmd") void this.onCommand(m);
        else if (m.type === "notify") this.o.onEvent?.({ type: "notify", detail: `${m.title}: ${m.body}` });
      };
      ws.onclose = () => this.o.onEvent?.({ type: "disconnected" });
      ws.onerror = () => reject(new Error("Could not connect"));
    });
  }
  stop() { this.ws?.close(); }

  private async verify(c: any): Promise<string | null> {
    if (c.type !== "cmd" || c.v !== 1) return "bad-version";
    if (!(await verifyEd25519(this.o.serverPublicKey, canonicalJson({ ...c, sig: undefined }), String(c.sig ?? "")))) return "bad-signature";
    if (c.deviceId !== this.o.deviceId) return "wrong-device";
    const now = Date.now();
    if (now > c.exp || c.exp - c.iat > 120_000) return "expired";
    if (c.iat > now + 30_000) return "not-yet-valid";
    for (const [k, e] of this.seen) if (e < now) this.seen.delete(k);
    if (this.seen.has(c.nonce) || this.seen.has(`id:${c.id}`)) return "replay";
    if (c.grantVersion < this.maxGrantVersion) return "stale-grants";
    this.seen.set(c.nonce, c.exp + 30_000); this.seen.set(`id:${c.id}`, c.exp + 30_000);
    this.maxGrantVersion = Math.max(this.maxGrantVersion, c.grantVersion);
    return null;
  }

  async onCommand(c: any) {
    const reply = async (r: { ok: boolean; data?: unknown; error?: { code: string; message: string } }) => {
      const frame: Record<string, unknown> = { type: "result", id: c.id, ...r };
      frame.sig = await this.o.keys.sign(canonicalJson({ ...frame, sig: undefined }));
      this.ws?.send(JSON.stringify(frame)); return frame;
    };
    const bad = await this.verify(c);
    if (bad) { this.o.onEvent?.({ type: "refused", detail: bad }); return reply({ ok: false, error: { code: bad, message: `The command was refused (${bad})` } }); }
    try { const data = await this.run(c); this.o.onEvent?.({ type: "command", detail: c.op }); return await reply({ ok: true, data }); }
    catch (e) { return reply({ ok: false, error: e instanceof OpError ? { code: e.code, message: e.message } : { code: "device_error", message: "The command failed in the browser" } }); }
  }

  private async run(c: { op: string; args: Record<string, any> }): Promise<unknown> {
    const a = c.args;
    if (c.op === "ping") return { pong: true };
    if (c.op === "grants.set") { this.state = { grants: a.grants ?? [], perms: { filesSync: !!a.perms?.filesSync, machineControl: !!a.perms?.machineControl }, killed: !!a.killed }; return { applied: true }; }
    if (c.op === "kill") { this.state.killed = true; return { killed: true }; }
    if (c.op === "notify" || c.op === "perm.set") return { ok: true };
    if (this.state.killed) throw new OpError("killed", "The kill switch is on");
    const p = this.state.perms;
    switch (c.op) {
      case "fs.read": if (!p.machineControl && !p.filesSync) throw new OpError("permission_off", "Both permissions are off"); return this.read(a);
      case "fs.write": if (!p.machineControl && !(p.filesSync && a.writeBack)) throw new OpError("permission_off", "Writing needs \"Work on my machine remotely\" or an approved write-back"); return this.write(a);
      case "sync.push": if (!p.filesSync) throw new OpError("permission_off", "\"Download and work on our server\" is off"); return this.syncPush(a);
      case "fs.list": case "fs.search": case "fs.hash": case "fs.mkdir":
        if (!p.machineControl) throw new OpError("permission_off", "\"Work on my machine remotely\" is off");
        return c.op === "fs.list" ? this.list(a) : c.op === "fs.search" ? this.search(a) : c.op === "fs.hash" ? this.hash(a) : this.mkdir(a);
      default: throw new OpError("not_supported", "This is not available in the browser; install Kazini Link for it");
    }
  }

  /** Resolve a virtual path to a directory root + relative segments, applying the server grants AND what the person actually picked. */
  private resolve(path: unknown, right: "read" | "write"): { root: BrowserRoot; rel: string[]; vpath: string } {
    const segs = normalizeVirtual(path);
    if (!segs || !segs.length) throw new OpError("invalid_input", "path must be absolute and start with a folder you picked");
    const root = this.o.roots.get(segs[0]!);
    if (!root) throw new OpError("not_granted", "That folder was not picked in this tab");
    const vpath = "/" + segs.join("/");
    const now = Date.now();
    const g = this.state.grants.filter((x) => { const gs = normalizeVirtual(x.path); return gs && segs.length >= gs.length && gs.every((s, i) => s === segs[i]) && (!x.expiresAt || new Date(x.expiresAt).getTime() > now) && x[right]; });
    if (!g.length) throw new OpError("not_granted", `That path is not inside a granted folder with ${right} access`);
    if (right === "write" && !root.writable) throw new OpError("not_granted", "You picked that folder without write access");
    return { root, rel: segs.slice(1), vpath };
  }
  private async dirOf(root: BrowserRoot, rel: string[], create = false): Promise<DirHandleLike> {
    let d = root.handle;
    for (const s of rel) { try { d = await d.getDirectoryHandle(s, { create }); } catch { throw new OpError("not_found", "Folder not found"); } }
    return d;
  }
  private async fileOf(root: BrowserRoot, rel: string[]): Promise<FileHandleLike> {
    if (!rel.length) throw new OpError("not_a_file", "Not a file");
    const d = await this.dirOf(root, rel.slice(0, -1));
    try { return await d.getFileHandle(rel[rel.length - 1]!); } catch { throw new OpError("not_found", "File not found"); }
  }

  private async read(a: any) {
    const { root, rel } = this.resolve(a.path, "read");
    const f = await (await this.fileOf(root, rel)).getFile();
    const max = Math.min(Number(a.maxBytes) || 20_000_000, 20_000_000);
    if (f.size > max) throw new OpError("too_large", `File is ${f.size} bytes; the limit is ${max}`);
    const buf = new Uint8Array(await f.arrayBuffer());
    return { contentBase64: b64(buf), size: buf.length, sha256: await sha256(buf), mtime: new Date(f.lastModified).toISOString() };
  }
  private async write(a: any) {
    const { root, rel, vpath } = this.resolve(a.path, "write");
    if (!rel.length) throw new OpError("invalid_input", "path must name a file");
    if (typeof a.contentBase64 !== "string") throw new OpError("invalid_input", "contentBase64 is required");
    const data = unb64(a.contentBase64);
    const dir = await this.dirOf(root, rel.slice(0, -1), a.mkdirp === true);
    let existing: FileHandleLike | null = null;
    try { existing = await dir.getFileHandle(rel[rel.length - 1]!); } catch { existing = null; }
    if (existing) {
      const cur = await sha256(new Uint8Array(await (await existing.getFile()).arrayBuffer()));
      if (typeof a.ifSha === "string" && a.ifSha !== cur) throw new OpError("changed", "The file changed on this computer; it was not overwritten");
      if (!a.overwrite && a.ifSha === undefined) throw new OpError("exists", "The file exists; pass overwrite to replace it");
      if (a.ifSha === "") throw new OpError("changed", "The file already exists; it was not overwritten");
    } else if (typeof a.ifSha === "string" && a.ifSha !== "") throw new OpError("changed", "The file no longer exists");
    const h = await dir.getFileHandle(rel[rel.length - 1]!, { create: true });
    const w = await h.createWritable(); await w.write(data); await w.close();
    return { path: vpath, size: data.length, sha256: await sha256(data), created: !existing };
  }
  private async list(a: any) {
    const { root, rel, vpath } = this.resolve(a.path, "read");
    const d = await this.dirOf(root, rel);
    const entries: Array<{ name: string; type: string; size: number }> = [];
    for await (const [name, h] of d.entries()) { entries.push({ name, type: h.kind === "directory" ? "dir" : "file", size: h.kind === "file" ? (await h.getFile()).size : 0 }); if (entries.length >= 2000) break; }
    return { path: vpath, entries };
  }
  private async hash(a: any) { const r = await this.read(a); return { sha256: r.sha256, size: r.size }; }
  private async mkdir(a: any) { const { root, rel, vpath } = this.resolve(a.path, "write"); await this.dirOf(root, rel, true); return { path: vpath }; }
  private async search(a: any) {
    const { root, rel, vpath } = this.resolve(a.path, "read");
    const q = String(a.query ?? "").toLowerCase(); if (!q) throw new OpError("invalid_input", "query is required");
    const hits: Array<{ path: string; line: number; text: string }> = [];
    const walk = async (d: DirHandleLike, prefix: string) => {
      for await (const [name, h] of d.entries()) {
        if (hits.length >= 50) return;
        if (h.kind === "directory") await walk(h, `${prefix}/${name}`);
        else { const f = await h.getFile(); if (f.size > 1_000_000) continue; const t = new TextDecoder().decode(await f.arrayBuffer()); t.split("\n").forEach((l, i) => { if (hits.length < 50 && l.toLowerCase().includes(q)) hits.push({ path: `${prefix}/${name}`, line: i + 1, text: l.slice(0, 200) }); }); }
      }
    };
    await walk(await this.dirOf(root, rel), vpath);
    return { hits };
  }
  private async syncPush(a: any) {
    const r = await this.read({ path: a.path, maxBytes: a.maxBytes });
    const buf = unb64(r.contentBase64);
    const f = this.o.fetchImpl ?? fetch.bind(globalThis);
    const url = `${this.o.apiBase.replace(/\/+$/, "")}/v1/devices/${this.o.deviceId}/sync/files`;
    const headers = { authorization: `Bearer ${this.o.token}`, "content-type": "application/octet-stream" };
    const vpath = "/" + normalizeVirtual(a.path)!.join("/");
    const chunk = this.o.chunkBytes ?? 1024 * 1024;
    let offset = 0, last: any = null, throttled = 0;
    do {
      const end = Math.min(offset + chunk, buf.length);
      const res = await f(`${url}?path=${encodeURIComponent(vpath)}&offset=${offset}&total=${buf.length}&sha=${r.sha256}`, { method: "PUT", headers, body: buf.slice(offset, end) as BodyInit });
      const body: any = await res.json().catch(() => ({}));
      if (res.status === 409 && typeof body.received === "number") { offset = body.received; continue; }
      if (res.status === 429 && body?.error?.code === "rate_limited" && throttled++ < 200) {
        const wait = Math.min(60, Math.max(0, Number(res.headers.get("retry-after")) || 1));
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      if (!res.ok) throw new OpError(body?.error?.code ?? "upload_failed", body?.error?.message ?? `Upload failed (${res.status})`);
      last = body; offset = end;
    } while (offset < buf.length || !last?.complete);
    return { sha256: r.sha256, size: r.size };
  }
}
