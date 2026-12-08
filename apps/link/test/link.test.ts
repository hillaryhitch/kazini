import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { canonicalJson, generateKeypair, signBytes, newPairingCode } from "@kazini/link-core";
import { FileStore, IpcBridge, compareVersions, decideUpdate, decodeNative, encodeNative, openKeyStore, parsePairInput, paths, runNativeHost, stateDir, verifyArtifact, type Exec, type ReleaseManifest } from "../src/index.js";
import { main } from "../src/cli.js";

const tmp = () => mkdtemp(join(tmpdir(), "kz-link-"));

describe("pairing input", () => {
  const code = newPairingCode();
  it("accepts a bare code and a kazini:// link, normalising the code", () => {
    expect(parsePairInput(code.toLowerCase())?.code).toBe(code);
    expect(parsePairInput(`kazini://pair?code=${code}&server=https%3A%2F%2Fapi.example`)).toEqual({ code, server: "https://api.example" });
  });
  it("rejects other hosts, bad schemes, bad servers and junk", () => {
    expect(parsePairInput(`kazini://run?code=${code}`)).toBeNull();
    expect(parsePairInput(`kazini://pair?code=${code}&server=file:///etc/passwd`)).toBeNull();
    expect(parsePairInput("kazini://pair?code=NOPE")).toBeNull();
    expect(parsePairInput("rm -rf /")).toBeNull();
  });
});

describe("key store", () => {
  it("uses the macOS Keychain, Secret Service or DPAPI when present, else a 0600 file", async () => {
    const dir = await tmp();
    const ok: Exec = async () => ({ code: 0, out: "x" });
    expect((await openKeyStore(dir, { exec: ok, platform: "darwin" })).kind).toBe("keychain");
    expect((await openKeyStore(dir, { exec: ok, platform: "linux" })).kind).toBe("secret-service");
    expect((await openKeyStore(dir, { exec: ok, platform: "win32" })).kind).toBe("dpapi");
    const missing: Exec = async () => ({ code: 127, out: "" });
    expect((await openKeyStore(dir, { exec: missing, platform: "linux" })).kind).toBe("file");
    expect((await openKeyStore(dir, { exec: missing, platform: "darwin" })).kind).toBe("file");
  });
  it("the keychain adapter passes the secret to `security` and reads it back", async () => {
    const calls: string[][] = []; let stored = "";
    const x: Exec = async (f, a) => { calls.push([f, ...a]); if (a[0] === "add-generic-password") stored = a[a.indexOf("-w") + 1]!; return { code: 0, out: a[0] === "find-generic-password" ? stored + "\n" : "" }; };
    const ks = await openKeyStore(await tmp(), { exec: x, platform: "darwin" });
    await ks.set("dev:key", "SECRET"); expect(await ks.get("dev:key")).toBe("SECRET");
    expect(calls[1]).toEqual(expect.arrayContaining(["security", "add-generic-password", "-s", "kazini-link", "-a", "dev:key"]));
  });
  it("the file fallback is mode 0600 and round-trips", async () => {
    const dir = await tmp(); const s = new FileStore(dir);
    await s.set("a", "b"); expect(await s.get("a")).toBe("b");
    if (process.platform !== "win32") expect((await stat(paths(dir).secrets)).mode & 0o777).toBe(0o600);
    await s.delete("a"); expect(await s.get("a")).toBeNull();
  });
});

describe("updater", () => {
  const rel = generateKeypair();
  const body: Omit<ReleaseManifest, "sig"> = { version: "0.2.0", releasedAt: "2026-12-01T00:00:00Z", artifacts: [{ os: "linux", arch: "x64", url: "https://dl.example/kl-0.2.0", sha256: "ab".repeat(32), size: 3 }] };
  const sign = (m: Omit<ReleaseManifest, "sig">): ReleaseManifest => ({ ...m, sig: signBytes(canonicalJson(m), rel.privateKey) });
  const base = { current: "0.1.0", publicKey: rel.publicKey, os: "linux", arch: "x64" };
  it("accepts a signed newer manifest and picks the artifact for this machine", () => {
    expect(decideUpdate({ ...base, manifest: sign(body) })).toMatchObject({ update: true, version: "0.2.0" });
    expect(decideUpdate({ ...base, arch: "arm64", manifest: sign(body) })).toMatchObject({ update: false });
  });
  it("rejects a tampered manifest, a wrong key, a downgrade, and anything past the pin", () => {
    const m = sign(body);
    expect(decideUpdate({ ...base, manifest: { ...m, artifacts: [{ ...m.artifacts[0]!, url: "https://evil.example/x" }] } })).toMatchObject({ update: false });
    expect(decideUpdate({ ...base, publicKey: generateKeypair().publicKey, manifest: m })).toMatchObject({ update: false });
    expect(decideUpdate({ ...base, current: "0.2.0", manifest: m })).toMatchObject({ update: false, reason: "Already up to date" });
    expect(decideUpdate({ ...base, pin: "0.1.5", manifest: m })).toMatchObject({ update: false, reason: "Pinned to 0.1.5" });
    expect(decideUpdate({ ...base, manifest: { ...body, sig: undefined } as ReleaseManifest })).toMatchObject({ update: false });
  });
  it("checks the artifact hash and size, and compares versions numerically", () => {
    const bytes = Buffer.from("abc");
    expect(verifyArtifact(bytes, { sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", size: 3 })).toBe(true);
    expect(verifyArtifact(bytes, { sha256: "00".repeat(32), size: 3 })).toBe(false);
    expect(verifyArtifact(bytes, { sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", size: 4 })).toBe(false);
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1);
  });
});

describe("browser extension bridge", () => {
  it("relays a call to an authenticated native host and back; refuses a wrong token", async () => {
    const dir = await tmp(); const sp = join(dir, "t.sock");
    const bridge = new IpcBridge(sp, "TOKEN", 2000); await bridge.start();
    try {
      // wrong token is dropped
      const bad = connect(sp); bad.write(JSON.stringify({ hello: "native-host", token: "nope" }) + "\n");
      await new Promise((r) => bad.on("close", r));
      expect(bridge.connected()).toBe(false);
      await expect(bridge.call("browser.tabs", {})).rejects.toThrow(/not connected/);
      // real host over fake stdio (the extension side)
      const stdin = new PassThrough(), stdout = new PassThrough();
      const host = runNativeHost({ socketPath: sp, token: "TOKEN", stdin, stdout });
      await vi.waitFor(() => expect(bridge.connected()).toBe(true));
      const got: unknown[] = []; const st = { buf: Buffer.alloc(0) };
      stdout.on("data", (c: Buffer) => { for (const m of decodeNative(st, c)) { got.push(m); const { id } = m as { id: string }; stdin.write(encodeNative({ id, ok: true, data: { tabs: [{ id: 1, url: "https://example.com" }] } })); } });
      expect(await bridge.call("browser.tabs", { q: 1 })).toEqual({ tabs: [{ id: 1, url: "https://example.com" }] });
      expect(got[0]).toMatchObject({ op: "browser.tabs", args: { q: 1 } });
      stdin.end(); await host;
      await vi.waitFor(() => expect(bridge.connected()).toBe(false));
    } finally { await bridge.stop(); }
  });
  it("native framing round-trips and refuses oversized frames", () => {
    const st = { buf: Buffer.alloc(0) }; const m = encodeNative({ a: "é" });
    expect([...decodeNative(st, m.subarray(0, 3)), ...decodeNative(st, m.subarray(3))]).toEqual([{ a: "é" }]);
    const big = Buffer.alloc(4); big.writeUInt32LE(2 * 1024 * 1024);
    expect(() => [...decodeNative({ buf: Buffer.alloc(0) }, big)]).toThrow(/too large/);
  });
});

describe("cli", () => {
  it("pairs against a server, keeps the key out of config.json, supports kill/resume/status and unpair", async () => {
    const dir = await tmp(); const env = { KAZINI_LINK_HOME: dir, KAZINI_LINK_KEYSTORE: "file" } as NodeJS.ProcessEnv;
    let seen: Record<string, unknown> = {};
    const srv = createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { seen = JSON.parse(b); res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ deviceId: "dev-1", deviceToken: "tok-1", serverPublicKey: "SPK", wsUrl: "ws://x/ws", apiBase: "http://x" })); }); });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(stateDir(env)).toBe(dir);
      expect(await main(["pair", "garbage"], env)).toBe(2);
      expect(await main(["pair", newPairingCode(), "--server", `http://127.0.0.1:${port}`], env)).toBe(0);
      expect(seen).toMatchObject({ tier: 1 }); expect(typeof seen.publicKey).toBe("string");
      const cfg = await readFile(paths(dir).config, "utf8");
      expect(cfg).toContain("dev-1"); expect(cfg).not.toContain("tok-1"); expect(cfg).not.toMatch(/PRIVATE|MC4CAQAw/);
      const secrets = JSON.parse(await readFile(paths(dir).secrets, "utf8"));
      expect(secrets["dev-1:token"]).toBe("tok-1"); expect(secrets["dev-1:key"].length).toBeGreaterThan(40);
      await main(["kill"], env); expect(await stat(paths(dir).kill)).toBeTruthy();
      await main(["resume"], env); await expect(stat(paths(dir).kill)).rejects.toThrow();
      expect(await main(["status"], env)).toBe(0);
      expect(await main(["unpair"], env)).toBe(0);
      await expect(readFile(paths(dir).config)).rejects.toThrow();
      expect(JSON.parse(await readFile(paths(dir).secrets, "utf8"))["dev-1:key"]).toBeUndefined();
      expect(await main(["run"], env)).toBe(2);
    } finally { write.mockRestore(); srv.close(); void writeFile; }
  });
});
