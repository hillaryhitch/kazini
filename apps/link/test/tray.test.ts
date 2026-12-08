/**
 * Tray / menu-bar kill switch (docs/DESKTOP-LINK.md section 4). The controller is tested with a fake helper and a fake server, and the
 * real helper process protocol with a stand-in script. The per-OS drawing helpers themselves could not be run on real desktops here.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LINUX_PY, MAC_JXA, WIN_PS1, SpawnHelper, TrayController, paths, statusLine, trayView, webUrlOf, type HelperEvent, type TrayHelper, type TrayState, type TrayView } from "../src/index.js";

const state = (o: Partial<TrayState> = {}): TrayState => ({ connected: true, pausedHere: false, pausedByServer: false, disconnected: false, perms: { filesSync: false, machineControl: false, screenControl: false }, ...o });

class FakeHelper implements TrayHelper {
  views: TrayView[] = []; onEvent: (e: HelperEvent) => void = () => {}; stopped = false; startWith: HelperEvent | null = { type: "ready" };
  async start(onEvent: (e: HelperEvent) => void) { this.onEvent = onEvent; if (this.startWith) queueMicrotask(() => onEvent(this.startWith!)); }
  async show(v: TrayView) { this.views.push(v); }
  async stop() { this.stopped = true; }
  get last() { return this.views[this.views.length - 1]!; }
}
const ids = (v: TrayView) => v.items.filter((i) => !i.separator).map((i) => i.id);

function setup(over: { fetchImpl?: typeof fetch; token?: string | undefined; apiBase?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kztray-"));
  const helper = new FakeHelper();
  const companion = { connected: true, currentState: { killed: false, perms: { filesSync: true, machineControl: false, screenControl: false } }, stopped: false, stop() { this.stopped = true; } };
  const opened: string[] = []; const forgotten = { v: false };
  const tray = new TrayController({
    dir, deviceId: "dev-1", apiBase: over.apiBase ?? "https://kazini.example/api", webUrl: "https://kazini.example", companion, token: async () => ("token" in over ? over.token : "tok-123"),
    forget: async () => { forgotten.v = true; }, helper, open: (u) => { opened.push(u); }, fetchImpl: over.fetchImpl, intervalMs: 30,
  });
  return { dir, helper, companion, opened, forgotten, tray };
}

describe("tray menu", () => {
  it("shows status, Pause, Disconnect and Open Devices page; Resume replaces Pause while paused", () => {
    const v = trayView(state({ perms: { filesSync: true, machineControl: false, screenControl: true } }));
    expect(ids(v)).toEqual(["status", "pause", "disconnect", "open", "quit"]);
    expect(v.items[0]).toMatchObject({ enabled: false, label: "Connected. Allowed: server workspace, screen control" });
    expect(ids(trayView(state({ pausedHere: true })))).toEqual(["status", "resume", "disconnect", "open", "quit"]);
  });
  it("says plainly what state the computer is in", () => {
    expect(statusLine(state())).toBe("Connected. All permissions are off");
    expect(statusLine(state({ connected: false }))).toMatch(/Offline/);
    expect(statusLine(state({ pausedHere: true }))).toMatch(/^Paused/);
    expect(statusLine(state({ pausedByServer: true }))).toMatch(/Paused from Kazini/);
    expect(statusLine(state({ disconnected: true }))).toMatch(/Disconnected/);
  });
  it("derives the web address from the API address unless it is configured", () => {
    const base = { deviceId: "d", serverPublicKey: "k", name: "n", ipcToken: "t", wsUrl: "w" };
    expect(webUrlOf({ ...base, apiBase: "https://kazini.example/api" })).toBe("https://kazini.example/");
    expect(webUrlOf({ ...base, apiBase: "https://api.kazini.example", webUrl: "https://app.kazini.example" })).toBe("https://app.kazini.example");
  });
});

describe("tray controller", () => {
  it("Pause writes the same KILL file the command line uses, Resume removes it, and the menu follows", async () => {
    const s = setup();
    expect(await s.tray.start()).toBe(true);
    expect(ids(s.helper.last)).toContain("pause");
    s.helper.onEvent({ type: "click", id: "pause" });
    await new Promise((r) => setTimeout(r, 80));
    expect(existsSync(paths(s.dir).kill)).toBe(true);
    expect(ids(s.helper.last)).toContain("resume");
    expect(s.helper.last.items[0]!.label).toMatch(/^Paused/);
    await s.tray.click("resume");
    expect(existsSync(paths(s.dir).kill)).toBe(false);
    expect(ids(s.helper.last)).toContain("pause");
    await s.tray.stop();
  });
  it("notices a KILL file made from the command line", async () => {
    const s = setup(); await s.tray.start();
    writeFileSync(paths(s.dir).kill, "x");
    await new Promise((r) => setTimeout(r, 120));
    expect(ids(s.helper.last)).toContain("resume");
    await s.tray.stop();
  });
  it("Open Devices page opens only the web app's /devices address", async () => {
    const s = setup(); await s.tray.start();
    await s.tray.click("open");
    expect(s.opened).toEqual(["https://kazini.example/devices"]);
    await s.tray.stop();
  });
  it("Disconnect asks the server with the device token, then forgets the key and stops", async () => {
    const calls: Array<{ url: string; auth: string | null; method: string }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => { calls.push({ url, auth: new Headers(init.headers).get("authorization"), method: String(init.method) }); return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;
    const s = setup({ fetchImpl }); await s.tray.start();
    expect(await s.tray.click("disconnect")).toBe("Disconnected");
    expect(calls).toEqual([{ url: "https://kazini.example/api/v1/devices/dev-1/disconnect", auth: "Bearer tok-123", method: "POST" }]);
    expect(s.forgotten.v).toBe(true); expect(s.companion.stopped).toBe(true);
    expect(s.helper.last.items[0]!.label).toMatch(/Disconnected/);
    expect(s.helper.last.items.filter((i) => ["pause", "disconnect"].includes(i.id)).every((i) => i.enabled === false)).toBe(true);
    await s.tray.stop();
  });
  it("if the server cannot be reached, Disconnect fails safe: access is paused and nothing is forgotten", async () => {
    const s = setup({ fetchImpl: (async () => { throw new Error("offline"); }) as unknown as typeof fetch }); await s.tray.start();
    const msg = await s.tray.click("disconnect");
    expect(msg).toMatch(/Could not reach Kazini.*paused/);
    expect(existsSync(paths(s.dir).kill)).toBe(true);
    expect(s.forgotten.v).toBe(false);
    await s.tray.stop();
  });
  it("a server error is also fail safe, while 401 (already revoked) is treated as disconnected", async () => {
    const mk = (status: number) => (async () => new Response("{}", { status })) as unknown as typeof fetch;
    const a = setup({ fetchImpl: mk(500) }); await a.tray.start(); expect(await a.tray.click("disconnect")).toMatch(/Could not reach/); expect(a.forgotten.v).toBe(false); await a.tray.stop();
    const b = setup({ fetchImpl: mk(401) }); await b.tray.start(); expect(await b.tray.click("disconnect")).toBe("Disconnected"); expect(b.forgotten.v).toBe(true); await b.tray.stop();
  });
  it("reports when no icon can be shown, without breaking the command line", async () => {
    const s = setup(); s.helper.startWith = { type: "unavailable", reason: "no system tray here" };
    expect(await s.tray.start()).toBe(false);
    expect(s.tray.unavailableReason).toBe("no system tray here");
    expect(s.helper.stopped).toBe(true);
  });
});

describe("tray helper process", () => {
  const stops: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const s of stops.splice(0)) await s(); });
  it("speaks line-delimited JSON: gets the menu through the view file and reports clicks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kzhelper-"));
    const script = join(dir, "fake-helper.mjs");
    // A stand-in for the OS helper: it reads the view file it is given and "clicks" the first enabled item.
    writeFileSync(script, `import fs from "node:fs"; const f = process.argv[2]; console.log(JSON.stringify({type:"ready"}));
      const t = setInterval(() => { try { const v = JSON.parse(fs.readFileSync(f, "utf8")); const it = v.items.find((i) => i.enabled !== false && !i.separator); console.log(JSON.stringify({type:"click", id: it.id})); clearInterval(t); } catch {} }, 50);
      setInterval(() => {}, 1000);`);
    const events: HelperEvent[] = [];
    const h = new SpawnHelper(dir, process.platform, { file: process.execPath, args: [script] });
    stops.push(() => h.stop());
    await h.start((e) => events.push(e), () => {});
    await new Promise((r) => setTimeout(r, 300));
    await h.show(trayView(state()));
    await new Promise((r) => setTimeout(r, 400));
    expect(events).toEqual([{ type: "ready" }, { type: "click", id: "pause" }]);
  });
  it("reports unavailable when the interpreter is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kzhelper-"));
    const events: HelperEvent[] = [];
    const h = new SpawnHelper(dir, "linux", { file: "/nonexistent/interpreter", args: [] });
    await h.start((e) => events.push(e), () => {});
    await new Promise((r) => setTimeout(r, 200));
    expect(events[0]).toMatchObject({ type: "unavailable" });
  });
  it("the Linux helper script is valid Python and reports unavailable (exit 3) when GTK/AppIndicator is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "kzpy-")); const f = join(dir, "h.py"); writeFileSync(f, LINUX_PY);
    execFileSync("python3", ["-I", "-m", "py_compile", f]);
    const probe = spawnSync("python3", ["-I", "-c", "import gi; gi.require_version('Gtk','3.0'); from gi.repository import Gtk"], { encoding: "utf8" });
    const r = spawnSync("python3", [f, join(dir, "view.json")], { encoding: "utf8", timeout: 5000 });
    if (probe.status === 0) return; // a real desktop stack is present: the script would open an icon, which we do not exercise here
    expect(r.status).toBe(3);
    expect(JSON.parse(r.stdout.trim().split("\n")[0]!)).toMatchObject({ type: "unavailable" });
  });
  it("the macOS and Windows scripts carry the same protocol (type/click/ready) and contain no network access", () => {
    for (const s of [MAC_JXA, WIN_PS1, LINUX_PY]) {
      expect(s).toMatch(/ready/); expect(s).toMatch(/click/); expect(s).toMatch(/unavailable|tooltip/);
      expect(s).not.toMatch(/https?:\/\/|WebClient|Invoke-WebRequest|curl|urllib|socket/i);
    }
  });
});

describe("disconnect against a real server socket", () => {
  it("sends the bearer token over HTTP and treats 200 as done", async () => {
    let seen: { url?: string; auth?: string } = {};
    const srv = http.createServer((req, res) => { seen = { url: req.url, auth: req.headers.authorization }; res.setHeader("content-type", "application/json"); res.end("{\"ok\":true}"); });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as import("node:net").AddressInfo).port;
    const s = setup({ apiBase: `http://127.0.0.1:${port}` }); await s.tray.start();
    expect(await s.tray.click("disconnect")).toBe("Disconnected");
    expect(seen).toEqual({ url: "/v1/devices/dev-1/disconnect", auth: "Bearer tok-123" });
    await s.tray.stop(); srv.close();
  });
});
