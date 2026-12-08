/** Native dialogs and notifications per OS. Each shells out to a tool that ships with (or is commonly on) the OS. Not verified on real machines in this repository. */
import { execFile } from "node:child_process";
import type { Notifier, PromptRequest, Prompter } from "./companion.js";

const TITLES: Record<string, string> = {
  folder_access: "open a folder", delete: "delete a file", overwrite: "replace a file", command: "run a command",
  screen: "look at your screen", keyboard: "use your keyboard and mouse", egress: "copy files off this computer",
};
export const describePrompt = (p: PromptRequest) => `Kazini wants to ${TITLES[p.kind] ?? p.kind}.\n\n${String(p.detail.summary ?? "")}`;

const run = (file: string, args: string[]) => new Promise<{ code: number; out: string }>((resolve) => {
  execFile(file, args, { timeout: 10 * 60_000 }, (err, stdout) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: String(stdout ?? "") }));
});

/** macOS: osascript. Linux: zenity (kdialog as fallback). Windows: PowerShell MessageBox. Buttons: Allow once, For this task, Always, Deny. */
export class NativePrompter implements Prompter {
  constructor(private readonly platform = process.platform) {}
  async ask(p: PromptRequest): Promise<{ decision: "approved" | "rejected"; scope: "once" | "task" | "always" }> {
    const text = describePrompt(p);
    const deny = { decision: "rejected" as const, scope: "once" as const };
    if (this.platform === "darwin") {
      const script = `button returned of (display dialog ${JSON.stringify(text)} with title "Kazini Link" buttons {"Deny","Allow once","Allow"} default button "Deny" cancel button "Deny" with icon caution giving up after 600)`;
      const r = await run("osascript", ["-e", script]);
      return r.code === 0 && /Allow once/.test(r.out) ? { decision: "approved", scope: "once" } : r.code === 0 && /Allow/.test(r.out) ? { decision: "approved", scope: p.kind === "folder_access" ? "always" : "task" } : deny;
    }
    if (this.platform === "win32") {
      const ps = `Add-Type -AssemblyName PresentationFramework; $r=[System.Windows.MessageBox]::Show(${JSON.stringify(text).replace(/"/g, "'")}+"\`n\`nYes = allow once, No = deny, Cancel = deny","Kazini Link","YesNo","Warning"); Write-Output $r`;
      const r = await run("powershell", ["-NoProfile", "-Command", ps]);
      return /Yes/.test(r.out) ? { decision: "approved", scope: "once" } : deny;
    }
    const z = await run("zenity", ["--question", "--title=Kazini Link", `--text=${text}`, "--ok-label=Allow once", "--cancel-label=Deny", "--timeout=600"]);
    if (z.code === 0) return { decision: "approved", scope: "once" };
    if (z.code === 1 || z.code === 5) return deny;
    const k = await run("kdialog", ["--title", "Kazini Link", "--yesno", text]);
    return k.code === 0 ? { decision: "approved", scope: "once" } : deny;
  }
}

export class NativeNotifier implements Notifier {
  constructor(private readonly platform = process.platform) {}
  notify(title: string, body: string) {
    if (this.platform === "darwin") void run("osascript", ["-e", `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`]);
    else if (this.platform === "win32") void run("powershell", ["-NoProfile", "-Command", `[reflection.assembly]::loadwithpartialname('System.Windows.Forms')|Out-Null;$n=New-Object System.Windows.Forms.NotifyIcon;$n.Icon=[System.Drawing.SystemIcons]::Information;$n.Visible=$true;$n.ShowBalloonTip(5000,'${title.replace(/'/g, "")}','${body.replace(/'/g, "")}',[System.Windows.Forms.ToolTipIcon]::Info)`]);
    else void run("notify-send", [title, body]);
  }
}

/** For tests and headless installs: decide by rule. */
export class RulePrompter implements Prompter {
  readonly asked: PromptRequest[] = [];
  constructor(private readonly rule: (p: PromptRequest) => "approved" | "rejected" = () => "approved", private readonly scope: "once" | "task" | "always" = "once") {}
  async ask(p: PromptRequest) { this.asked.push(p); return { decision: this.rule(p), scope: this.scope }; }
}
