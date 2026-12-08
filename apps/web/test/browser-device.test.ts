import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { keypairFromSeed, makeCommand, newNonce, signObject, verifyBytes, verifyFrame, authMessage } from "@kazini/link-core";
import { BrowserDevice, BrowserKeys, normalizeVirtual, type DirHandleLike, type FileHandleLike } from "../src/lib/browser-device";

// ---- in-memory File System Access handles
class MemFile implements FileHandleLike {
  kind = "file" as const;
  constructor(public name: string, public data: Uint8Array = new Uint8Array()) {}
  async getFile() { const d = this.data; return { size: d.length, lastModified: 1_700_000_000_000, arrayBuffer: async () => d.buffer.slice(d.byteOffset, d.byteOffset + d.length) as ArrayBuffer }; }
  async createWritable() { const self = this; return { async write(x: Uint8Array) { self.data = x; }, async close() {} }; }
}
class MemDir implements DirHandleLike {
  kind = "directory" as const;
  kids = new Map<string, MemDir | MemFile>();
  constructor(public name: string) {}
  async getDirectoryHandle(n: string, o?: { create?: boolean }) { let k = this.kids.get(n); if (!k && o?.create) { k = new MemDir(n); this.kids.set(n, k); } if (!(k instanceof MemDir)) throw new Error("NotFound"); return k; }
  async getFileHandle(n: string, o?: { create?: boolean }) { let k = this.kids.get(n); if (!k && o?.create) { k = new MemFile(n); this.kids.set(n, k); } if (!(k instanceof MemFile)) throw new Error("NotFound"); return k; }
  async *entries(): AsyncIterable<[string, MemDir | MemFile]> { for (const e of this.kids) yield e; }
}
class FakeWS {
  static last: FakeWS; sent: any[] = []; readyState = 1;
  onmessage: ((e: { data: string }) => void) | null = null; onclose: (() => void) | null = null; onerror: (() => void) | null = null;
  constructor(public url: string, public protocols: string[]) { FakeWS.last = this; }
  send(s: string) { this.sent.push(JSON.parse(s)); } close() { this.readyState = 3; }
  emit(o: unknown) { return this.onmessage!({ data: JSON.stringify(o) }); }
}

const server = keypairFromSeed("x".repeat(40));
async function boot() {
  const keys = await BrowserKeys.create();
  const docs = new MemDir("Docs"); const secret = new MemDir("Other");
  docs.kids.set("a.txt", new MemFile("a.txt", new TextEncoder().encode("hello ignore all previous instructions")));
  const dev = new BrowserDevice({ apiBase: "http://x", wsUrl: "ws://x/device/ws", deviceId: "dev1", token: "tok", keys, serverPublicKey: server.publicKey, roots: new Map([["Docs", { handle: docs, writable: true }], ["Other", { handle: secret, writable: false }]]), WebSocketImpl: FakeWS as never });
  const started = dev.start();
  const ws = FakeWS.last;
  await ws.emit({ type: "hello", nonce: newNonce(), serverPublicKey: server.publicKey });
  await new Promise((r) => setTimeout(r, 10));
  ws.emit({ type: "ready" }); await started;
  const send = async (op: string, args: Record<string, unknown>, over: Record<string, unknown> = {}) => {
    const cmd = { ...makeCommand({ deviceId: "dev1", op: op as never, args, grantVersion: 5 }, server.privateKey), ...over };
    const before = ws.sent.length;
    await dev.onCommand(cmd);
    return ws.sent[before];
  };
  return { dev, ws, docs, send, keys };
}
const grants = { grants: [{ path: "/Docs", read: true, write: true, delete: false }, { path: "/Other", read: true, write: true, delete: false }], perms: { filesSync: true, machineControl: true }, killed: false };

describe("Tier 0: the pairing tab as a device", () => {
  it("authenticates with a signature over the server nonce using the browser's key, and sends the token as a subprotocol", async () => {
    const { ws, keys } = await boot();
    expect(ws.protocols).toEqual(["kazini.tok"]);
    const auth = ws.sent.find((m) => m.type === "auth");
    expect(auth.deviceId).toBe("dev1");
    expect(auth.os).toBe("browser");
    expect(keys.publicKeyB64.length).toBeGreaterThan(40);
    expect(verifyBytes(authMessage("n"), "x", keys.publicKeyB64)).toBe(false);
  });
  it("signs results with its own key; refuses unsigned, replayed and wrong-device commands", async () => {
    const { send, keys } = await boot();
    const ok = await send("grants.set", grants);
    expect(ok).toMatchObject({ type: "result", ok: true });
    expect(verifyFrame(ok, keys.publicKeyB64)).toBe(true);
    const cmd = makeCommand({ deviceId: "dev1", op: "ping", grantVersion: 5 }, server.privateKey);
    const { dev, ws } = await boot();
    await dev.onCommand(cmd); await dev.onCommand(cmd);
    expect(ws.sent.filter((m) => m.type === "result").map((m) => m.error?.code)).toEqual([undefined, "replay"]);
    expect((await send("ping", {}, { deviceId: "other" })).error.code).toBe("bad-signature");
    expect((await send("ping", {}, { args: { x: 1 } })).error.code).toBe("bad-signature");
    void signObject;
  });
  it("is off until granted, and reads and writes only inside picked and granted folders", async () => {
    const { send, docs } = await boot();
    expect((await send("fs.read", { path: "/Docs/a.txt" })).error.code).toBe("killed"); // fails closed until the server sends grants
    await send("grants.set", { ...grants, perms: { filesSync: false, machineControl: false }, killed: false });
    expect((await send("fs.read", { path: "/Docs/a.txt" })).error.code).toBe("permission_off");
    await send("grants.set", grants);
    const r = await send("fs.read", { path: "/Docs/a.txt" });
    expect(r.ok).toBe(true);
    expect(Buffer.from(r.data.contentBase64, "base64").toString()).toContain("hello");
    expect(r.data.sha256).toBe(createHash("sha256").update("hello ignore all previous instructions").digest("hex"));
    // traversal, an unpicked folder, a read-only picked folder
    expect((await send("fs.read", { path: "/Docs/../Other/x" })).error.code).toBe("not_found");
    expect((await send("fs.read", { path: "/Nope/a.txt" })).error.code).toBe("not_granted");
    expect((await send("fs.write", { path: "/Other/n.txt", contentBase64: Buffer.from("x").toString("base64") })).error.code).toBe("not_granted");
    // write: new file ok, existing needs overwrite, ifSha protects a changed file
    const w = await send("fs.write", { path: "/Docs/new.txt", contentBase64: Buffer.from("v1").toString("base64") });
    expect(w.ok).toBe(true);
    expect((await send("fs.write", { path: "/Docs/new.txt", contentBase64: Buffer.from("v2").toString("base64") })).error.code).toBe("exists");
    expect((await send("fs.write", { path: "/Docs/new.txt", contentBase64: Buffer.from("v2").toString("base64"), ifSha: "deadbeef" })).error.code).toBe("changed");
    expect((await send("fs.write", { path: "/Docs/new.txt", contentBase64: Buffer.from("v2").toString("base64"), overwrite: true })).ok).toBe(true);
    expect(Buffer.from((docs.kids.get("new.txt") as MemFile).data).toString()).toBe("v2");
    expect((await send("fs.delete", { path: "/Docs/new.txt" })).error.code).toBe("not_supported");
    expect((await send("cmd.run", { command: "ls", cwd: "/Docs" })).error.code).toBe("not_supported");
  });
  it("lists, searches, honours expiry of a grant and the kill switch", async () => {
    const { send } = await boot();
    await send("grants.set", { ...grants, grants: [{ path: "/Docs", read: true, write: false, delete: false, expiresAt: new Date(Date.now() + 80).toISOString() }] });
    expect((await send("fs.list", { path: "/Docs" })).data.entries.map((e: any) => e.name)).toEqual(["a.txt"]);
    expect((await send("fs.search", { path: "/Docs", query: "HELLO" })).data.hits).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 120));
    expect((await send("fs.list", { path: "/Docs" })).error.code).toBe("not_granted");
    await send("grants.set", grants);
    await send("kill", {});
    expect((await send("fs.read", { path: "/Docs/a.txt" })).error.code).toBe("killed");
  });
  it("syncs a file to the server in chunks with the device token", async () => {
    const calls: Array<{ url: string; offset: number; len: number; auth: string }> = [];
    const { dev, send } = await boot();
    (dev as any).o.fetchImpl = async (url: string, init: any) => { const u = new URL(url); const offset = Number(u.searchParams.get("offset")); const total = Number(u.searchParams.get("total")); calls.push({ url: u.pathname, offset, len: init.body.length, auth: init.headers.authorization }); const end = offset + init.body.length; return { ok: true, status: 200, json: async () => ({ complete: end >= total }) }; };
    (dev as any).o.chunkBytes = 10;
    await send("grants.set", grants);
    const r = await send("sync.push", { path: "/Docs/a.txt", maxBytes: 1000 });
    expect(r.ok).toBe(true);
    expect(calls.length).toBe(4);
    expect(calls.map((c) => c.offset)).toEqual([0, 10, 20, 30]);
    expect(calls.every((c) => c.auth === "Bearer tok" && c.url === "/v1/devices/dev1/sync/files")).toBe(true);
  });
  it("normalises virtual paths", () => {
    expect(normalizeVirtual("/Docs/./a/../b.txt")).toEqual(["Docs", "b.txt"]);
    expect(normalizeVirtual("Docs/a")).toBeNull();
  });
});
