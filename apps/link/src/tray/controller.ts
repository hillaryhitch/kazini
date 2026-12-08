/**
 * The tray / menu-bar kill switch (docs/DESKTOP-LINK.md section 4). The controller owns the menu and what each item does; the drawing is
 * done by a per-OS helper (helpers.ts) behind the TrayHelper interface, so the logic is tested without a desktop.
 *
 * Pause and Resume use the same KILL file as `kazini-link kill|resume`, so the CLI, the file and the tray always agree.
 * Disconnect asks the server to revoke this computer (device token), then forgets the key locally.
 */
import { promises as fsp } from "node:fs";
import { paths } from "../config.js";

export interface TrayItem { id: string; label: string; enabled?: boolean; separator?: boolean }
export interface TrayView { tooltip: string; items: TrayItem[] }
export type HelperEvent = { type: "ready" } | { type: "click"; id: string } | { type: "unavailable"; reason: string };
export interface TrayHelper {
  start(onEvent: (e: HelperEvent) => void, onExit: (code: number | null) => void): Promise<void>;
  show(view: TrayView): Promise<void>;
  stop(): Promise<void>;
}
export interface TrayState {
  connected: boolean; pausedHere: boolean; pausedByServer: boolean; disconnected: boolean; busy?: string;
  perms: { filesSync: boolean; machineControl: boolean; screenControl: boolean };
}

export const MENU_IDS = { status: "status", pause: "pause", resume: "resume", disconnect: "disconnect", open: "open", quit: "quit" } as const;

export function statusLine(s: TrayState): string {
  if (s.disconnected) return "Disconnected from Kazini";
  if (s.pausedHere) return "Paused: the agent can do nothing on this computer";
  if (s.pausedByServer) return "Paused from Kazini (resume it on the Devices page)";
  if (!s.connected) return "Offline: reconnecting";
  const on = [s.perms.filesSync && "server workspace", s.perms.machineControl && "machine control", s.perms.screenControl && "screen control"].filter(Boolean);
  return on.length ? `Connected. Allowed: ${on.join(", ")}` : "Connected. All permissions are off";
}

export function trayView(s: TrayState): TrayView {
  const paused = s.pausedHere;
  return {
    tooltip: `Kazini Link: ${statusLine(s)}`,
    items: [
      { id: MENU_IDS.status, label: s.busy ?? statusLine(s), enabled: false },
      { id: "sep1", label: "", separator: true },
      paused ? { id: MENU_IDS.resume, label: "Resume", enabled: !s.disconnected } : { id: MENU_IDS.pause, label: "Pause all access", enabled: !s.disconnected },
      { id: MENU_IDS.disconnect, label: "Disconnect this computer", enabled: !s.disconnected },
      { id: MENU_IDS.open, label: "Open Devices page" },
      { id: "sep2", label: "", separator: true },
      { id: MENU_IDS.quit, label: "Hide this icon (keeps running)" },
    ],
  };
}

export interface TrayDeps {
  dir: string; deviceId: string; apiBase: string; webUrl: string;
  companion: { connected: boolean; currentState: { killed: boolean; perms: TrayState["perms"] }; stop(): unknown };
  token: () => Promise<string | undefined>;
  /** Forget the key, token and settings on this computer (the same thing `kazini-link unpair` does). */
  forget: () => Promise<void>;
  helper: TrayHelper;
  open: (url: string) => void | Promise<void>;
  fetchImpl?: typeof fetch;
  intervalMs?: number;
  log?: (s: string) => void;
}

export class TrayController {
  private timer: NodeJS.Timeout | null = null;
  private lastJson = "";
  private disconnected = false;
  private busy: string | undefined;
  private unavailable: string | null = null;
  constructor(private readonly d: TrayDeps) {}

  /** Returns false when the helper cannot show an icon on this desktop (the CLI and KILL file still work). */
  async start(): Promise<boolean> {
    const ready = new Promise<boolean>((resolve) => {
      void this.d.helper.start(
        (e) => {
          if (e.type === "ready") resolve(true);
          else if (e.type === "unavailable") { this.unavailable = e.reason; resolve(false); }
          else void this.click(e.id);
        },
        () => { this.stopTimer(); resolve(false); },
      ).catch((err) => { this.unavailable = String(err?.message ?? err); resolve(false); });
    });
    const ok = await Promise.race([ready, new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))]);
    if (!ok) { this.unavailable ??= "the tray helper did not start"; await this.d.helper.stop().catch(() => {}); return false; }
    await this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.d.intervalMs ?? 2000);
    this.timer.unref?.();
    return true;
  }
  get unavailableReason() { return this.unavailable; }
  async stop() { this.stopTimer(); await this.d.helper.stop(); }
  private stopTimer() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async state(): Promise<TrayState> {
    const pausedHere = !!(await fsp.stat(paths(this.d.dir).kill).catch(() => null));
    const cs = this.d.companion.currentState;
    return { connected: this.d.companion.connected, pausedHere, pausedByServer: cs.killed && !pausedHere && this.d.companion.connected, disconnected: this.disconnected, busy: this.busy, perms: cs.perms };
  }
  async refresh() {
    const view = trayView(await this.state());
    const j = JSON.stringify(view);
    if (j === this.lastJson) return;
    this.lastJson = j;
    await this.d.helper.show(view);
  }

  async click(id: string): Promise<string> {
    let msg = "";
    switch (id) {
      case MENU_IDS.pause: msg = await this.pause(); break;
      case MENU_IDS.resume: msg = await this.resume(); break;
      case MENU_IDS.disconnect: msg = await this.disconnect(); break;
      case MENU_IDS.open: msg = await this.openDevices(); break;
      case MENU_IDS.quit: await this.stop(); msg = "Tray hidden"; break;
      default: return "";
    }
    this.d.log?.(`tray: ${msg}`);
    if (id !== MENU_IDS.quit) await this.refresh();
    return msg;
  }
  async pause() { await fsp.mkdir(this.d.dir, { recursive: true, mode: 0o700 }); await fsp.writeFile(paths(this.d.dir).kill, new Date().toISOString()); return "Paused"; }
  async resume() { await fsp.rm(paths(this.d.dir).kill, { force: true }); return "Resumed"; }
  async openDevices() {
    const u = new URL("/devices", this.d.webUrl.endsWith("/") ? this.d.webUrl : this.d.webUrl + "/");
    if (u.protocol !== "https:" && u.protocol !== "http:") return "Not opened";
    await this.d.open(u.toString());
    return "Opened the Devices page";
  }
  /** Fail safe: if the server cannot be reached the computer is paused instead, and stays connected-but-blocked until the person tries again. */
  async disconnect(): Promise<string> {
    this.busy = "Disconnecting...";
    await this.refresh();
    try {
      const token = await this.d.token();
      if (!token) throw new Error("no device token");
      const f = this.d.fetchImpl ?? fetch;
      const res = await f(`${this.d.apiBase.replace(/\/+$/, "")}/v1/devices/${this.d.deviceId}/disconnect`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
      // 401 means the server already stopped trusting this device; either way it is safe to forget it here.
      if (!res.ok && res.status !== 401) throw new Error(`server answered ${res.status}`);
      await this.d.companion.stop();
      await this.d.forget();
      this.disconnected = true; this.busy = undefined;
      return "Disconnected";
    } catch (e) {
      await this.pause();
      this.busy = undefined;
      return `Could not reach Kazini (${(e as Error).message}); access is paused here instead. Try Disconnect again when you are online`;
    }
  }
}
