/** Starts the per-OS tray helper process. See helpers.ts for the protocol and for what has not been verified on real desktops. */
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { LINUX_PY, MAC_JXA, WIN_PS1 } from "./helpers.js";
import type { HelperEvent, TrayHelper, TrayView } from "./controller.js";

export class SpawnHelper implements TrayHelper {
  private child: ChildProcess | null = null;
  private readonly viewFile: string;
  /** `command` overrides the interpreter (used by tests with a fake helper script). */
  constructor(private readonly dir: string, private readonly platform: NodeJS.Platform = process.platform, private readonly command?: { file: string; args: string[] }) {
    this.viewFile = join(dir, "tray-view.json");
  }
  private async program(): Promise<{ file: string; args: string[] }> {
    if (this.command) return { file: this.command.file, args: [...this.command.args, this.viewFile] };
    if (this.platform === "darwin") { const f = join(this.dir, "tray-helper.js"); await fsp.writeFile(f, MAC_JXA); return { file: "osascript", args: ["-l", "JavaScript", f, this.viewFile] }; }
    if (this.platform === "win32") { const f = join(this.dir, "tray-helper.ps1"); await fsp.writeFile(f, WIN_PS1); return { file: "powershell", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", f, "-ViewFile", this.viewFile] }; }
    const f = join(this.dir, "tray-helper.py"); await fsp.writeFile(f, LINUX_PY); return { file: "python3", args: [f, this.viewFile] };
  }
  async start(onEvent: (e: HelperEvent) => void, onExit: (code: number | null) => void) {
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const p = await this.program();
    const child = spawn(p.file, p.args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    this.child = child;
    let buf = "";
    child.stdout!.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        try { const e = JSON.parse(line) as HelperEvent; if (e && typeof e.type === "string") onEvent(e); } catch { /* ignore noise */ }
      }
    });
    child.on("error", (err) => { onEvent({ type: "unavailable", reason: err.message }); });
    child.on("exit", (code) => onExit(code));
  }
  async show(view: TrayView) {
    const tmp = this.viewFile + ".tmp";
    await fsp.writeFile(tmp, JSON.stringify(view), { mode: 0o600 });
    await fsp.rename(tmp, this.viewFile);
  }
  async stop() { this.child?.kill(); this.child = null; await fsp.rm(this.viewFile, { force: true }).catch(() => {}); }
}

/** Opens a web page in the person's default browser. Only http(s) URLs are ever passed here. */
export function openUrl(url: string, platform: NodeJS.Platform = process.platform) {
  if (!/^https?:\/\//i.test(url)) return;
  if (platform === "darwin") execFile("open", [url], () => {});
  else if (platform === "win32") execFile("cmd", ["/c", "start", "", url.replace(/&/g, "^&")], () => {});
  else execFile("xdg-open", [url], () => {});
}
