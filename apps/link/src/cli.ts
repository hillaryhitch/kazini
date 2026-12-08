/** kazini-link: pair, run (foreground or as a service), status, kill/resume, unpair, update check, native host, protocol handler install. */
import { promises as fsp } from "node:fs";
import { homedir, platform, arch } from "node:os";
import { join } from "node:path";
import { Companion, type CompanionOptions } from "./companion.js";
import { NativeNotifier, NativePrompter } from "./prompter.js";
import { ensureDir, loadConfig, paths, saveConfig, stateDir, webUrlOf, type LinkConfig } from "./config.js";
import { openKeyStore } from "./keystore.js";
import { pairDevice, parsePairInput } from "./pairing.js";
import { IpcBridge, runNativeHost } from "./ipc.js";
import { decideUpdate, verifyArtifact, type ReleaseManifest } from "./updater.js";
import { randomBytes } from "node:crypto";
import { TrayController } from "./tray/controller.js";
import { SpawnHelper, openUrl } from "./tray/spawn.js";

export const VERSION = "0.1.0";
const out = (s: string) => process.stdout.write(s + "\n");
const HELP = `Kazini Link ${VERSION}
  kazini-link pair <code | kazini://pair?...> [--server URL]   connect this computer (everything starts off)
  kazini-link run [--tray]                                      stay connected; --tray adds a menu-bar / system-tray icon with the kill switch
  kazini-link status                                            show connection, permissions and folders
  kazini-link kill | resume                                     pause or resume all agent access instantly
  kazini-link unpair                                            forget this computer's key and settings
  kazini-link update [--manifest FILE]                          check a signed release manifest
  kazini-link configure [--update-key K] [--pin X.Y.Z] [--tls-pin SHA256] [--web-url URL]   set update key, version pin, TLS pin or the Kazini web address
  kazini-link protocol install                                  register kazini:// links with this OS
  kazini-link native-host                                       used by the browser extension (not run by hand)
`;

export async function main(argv: string[], env = process.env): Promise<number> {
  // Chrome starts a native-messaging host with the caller's origin as the first argument.
  const [cmd, ...rest] = argv[0]?.startsWith("chrome-extension://") ? ["native-host"] : argv;
  const dir = stateDir(env);
  const flag = (n: string) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  const store = () => openKeyStore(dir, { forceFile: env.KAZINI_LINK_KEYSTORE === "file" });
  switch (cmd) {
    case "pair": {
      const parsed = parsePairInput(rest.find((a) => !a.startsWith("--") && a !== flag("--server")) ?? "");
      if (!parsed) { out("That is not a valid pairing code or link."); return 2; }
      const server = flag("--server") ?? parsed.server ?? env.KAZINI_SERVER;
      if (!server) { out("Which Kazini server? Pass --server https://your-kazini or use the link from the web app."); return 2; }
      const r = await pairDevice({ code: parsed.code, server, os: platform(), version: VERSION });
      const ks = await store();
      await ks.set(`${r.deviceId}:key`, r.privateKey); await ks.set(`${r.deviceId}:token`, r.deviceToken);
      await ensureDir(dir);
      await saveConfig(dir, { apiBase: r.apiBase, wsUrl: r.wsUrl, deviceId: r.deviceId, serverPublicKey: r.serverPublicKey, name: "this computer", ipcToken: randomBytes(24).toString("base64url") });
      out(`Paired. Your key is kept in: ${ks.kind === "file" ? "a private file (no OS credential store found)" : ks.kind}.`);
      out("Everything is OFF until you turn on a permission in Kazini, on the Devices page. Run: kazini-link run");
      return 0;
    }
    case "run": {
      const c = await loadConfig(dir);
      if (!c) { out("Not paired. Run: kazini-link pair <code>"); return 2; }
      const ks = await store();
      const privateKey = await ks.get(`${c.deviceId}:key`); const token = await ks.get(`${c.deviceId}:token`);
      if (!privateKey || !token) { out("The device key is missing from the credential store. Pair again."); return 2; }
      const ipc = new IpcBridge(paths(dir).socket, c.ipcToken); await ipc.start();
      const o: CompanionOptions = { apiBase: c.apiBase, wsUrl: c.wsUrl, deviceId: c.deviceId, token, privateKey, serverPublicKey: c.serverPublicKey, home: homedir(), os: platform(), version: VERSION, prompter: new NativePrompter(), notifier: new NativeNotifier(), browser: ipc, killSwitch: async () => !!(await fsp.stat(paths(dir).kill).catch(() => null)), tlsPinSha256: c.tlsPinSha256, onLog: (l) => out(l) };
      const comp = new Companion(o);
      const stop = () => { void comp.stop(); void ipc.stop(); };
      process.on("SIGINT", stop); process.on("SIGTERM", stop);
      await comp.start();
      out(`Connected as ${c.deviceId}. Kill switch: kazini-link kill (or create ${paths(dir).kill}).`);
      let done: () => void = () => {};
      const finished = new Promise<void>((r) => { done = r; });
      if (rest.includes("--tray") || env.KAZINI_LINK_TRAY === "1") {
        const tray = new TrayController({
          dir, deviceId: c.deviceId, apiBase: c.apiBase, webUrl: webUrlOf(c), companion: comp, token: async () => (await store()).get(`${c.deviceId}:token`).then((t) => t ?? undefined),
          forget: async () => { await forgetLocal(dir, c, await store()); void ipc.stop(); setTimeout(done, 2000); },
          helper: new SpawnHelper(dir), open: openUrl, log: (l) => out(l),
        });
        if (await tray.start()) out("Tray icon is running. Pause, Resume, Disconnect and Open Devices page are in its menu.");
        else out(`No tray icon on this desktop (${tray.unavailableReason}). The command line and the KILL file still work: kazini-link kill | resume.`);
      }
      await finished;
      return 0;
    }
    case "status": {
      const c = await loadConfig(dir);
      if (!c) { out("Not paired."); return 0; }
      const killed = !!(await fsp.stat(paths(dir).kill).catch(() => null));
      out(`Device ${c.deviceId}\nServer ${c.apiBase}\nPaused: ${killed ? "yes (kill file present)" : "no"}\nKey store: ${(await store()).kind}`);
      return 0;
    }
    case "kill": await ensureDir(dir); await fsp.writeFile(paths(dir).kill, new Date().toISOString()); out("Paused. The agent can do nothing on this computer until you run: kazini-link resume"); return 0;
    case "resume": await fsp.rm(paths(dir).kill, { force: true }); out("Resumed. Permissions are still whatever you set in Kazini."); return 0;
    case "unpair": {
      const c = await loadConfig(dir);
      if (c) await forgetLocal(dir, c, await store());
      out("Forgotten on this computer. Also disconnect it on the Devices page so the server stops trusting it."); return 0;
    }
    case "update": {
      const c = await loadConfig(dir); const mf = flag("--manifest");
      if (!c?.updatePublicKey) { out("No release key is configured, so updates are disabled."); return 2; }
      if (!mf) { out("Pass --manifest FILE (the installer fetches it from the release URL)."); return 2; }
      const m = JSON.parse(await fsp.readFile(mf, "utf8")) as ReleaseManifest;
      const d = decideUpdate({ current: VERSION, manifest: m, publicKey: c.updatePublicKey, os: platform(), arch: arch(), pin: c.versionPin });
      out(d.update ? `Update ${d.version} available: ${d.artifact.url}` : d.reason);
      void verifyArtifact; return d.update ? 0 : 1;
    }
    case "configure": {
      const c = await loadConfig(dir); if (!c) { out("Not paired yet. Pair first."); return 2; }
      const next: LinkConfig = { ...c, updatePublicKey: flag("--update-key") ?? c.updatePublicKey, updateUrl: flag("--update-url") ?? c.updateUrl, versionPin: flag("--pin") ?? c.versionPin, tlsPinSha256: flag("--tls-pin") ?? c.tlsPinSha256, webUrl: flag("--web-url") ?? c.webUrl };
      await saveConfig(dir, next); out("Saved."); return 0;
    }
    case "verify-manifest": {
      const [file, key] = rest; if (!file || !key) { out("Usage: kazini-link verify-manifest FILE PUBLICKEY"); return 2; }
      const { verifyManifest } = await import("./updater.js");
      const ok = verifyManifest(JSON.parse(await fsp.readFile(file, "utf8")) as ReleaseManifest, key); out(ok ? "valid" : "INVALID"); return ok ? 0 : 1;
    }
    case "extension": {
      if (rest[0] !== "install" || !flag("--id")) { out("Usage: kazini-link extension install --id <extension id>"); return 2; }
      return installNativeHost(flag("--id")!);
    }
    case "protocol": return protocolInstall(rest[0]);
    case "native-host": { const c = await loadConfig(dir); if (!c) return 2; await runNativeHost({ socketPath: paths(dir).socket, token: c.ipcToken }); return 0; }
    default: out(HELP); return cmd ? 2 : 0;
  }
}

/** Forget the key, token and settings on this computer. */
async function forgetLocal(dir: string, c: LinkConfig, ks: Awaited<ReturnType<typeof openKeyStore>>) {
  await ks.delete(`${c.deviceId}:key`); await ks.delete(`${c.deviceId}:token`); await fsp.rm(paths(dir).config, { force: true });
}
/** Registers the native-messaging host so Chrome and Edge may start this app for the extension with that id only. */
async function installNativeHost(extId: string): Promise<number> {
  if (!/^[a-p]{32}$/.test(extId)) { out("That does not look like a Chrome extension id (32 letters a to p)."); return 2; }
  const manifest = { name: "com.kazini.link", description: "Kazini Link", path: process.execPath, type: "stdio", allowed_origins: [`chrome-extension://${extId}/`] };
  const os = platform(); const h = homedir();
  const dirs = os === "darwin" ? [join(h, "Library/Application Support/Google/Chrome/NativeMessagingHosts"), join(h, "Library/Application Support/Microsoft Edge/NativeMessagingHosts")]
    : os === "linux" ? [join(h, ".config/google-chrome/NativeMessagingHosts"), join(h, ".config/microsoft-edge/NativeMessagingHosts"), join(h, ".config/chromium/NativeMessagingHosts")] : [];
  if (os === "win32") {
    const f = join(stateDir(), "native-host.json"); await ensureDir(stateDir()); await fsp.writeFile(f, JSON.stringify(manifest, null, 2));
    out(`Run once in PowerShell:\n  reg add "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.kazini.link" /ve /t REG_SZ /d "${f}" /f\n  reg add "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.kazini.link" /ve /t REG_SZ /d "${f}" /f`); return 0;
  }
  for (const d of dirs) { await fsp.mkdir(d, { recursive: true }); await fsp.writeFile(join(d, "com.kazini.link.json"), JSON.stringify(manifest, null, 2)); }
  out(`Registered for chrome-extension://${extId}/ in ${dirs.length} browser location(s).`); return 0;
}

async function protocolInstall(sub?: string): Promise<number> {
  if (sub !== "install") { out("Usage: kazini-link protocol install"); return 2; }
  const exe = process.execPath; const os = platform();
  if (os === "linux") {
    const apps = join(homedir(), ".local", "share", "applications"); await fsp.mkdir(apps, { recursive: true });
    await fsp.writeFile(join(apps, "kazini-link.desktop"), `[Desktop Entry]\nName=Kazini Link\nExec="${exe}" pair %u\nType=Application\nTerminal=true\nMimeType=x-scheme-handler/kazini;\nNoDisplay=true\n`);
    out("Registered. Run: xdg-mime default kazini-link.desktop x-scheme-handler/kazini"); return 0;
  }
  out(os === "win32" ? `Add HKCU\\Software\\Classes\\kazini with shell\\open\\command = "${exe}" pair "%1" (the installer does this).` : "On macOS the .app bundle's Info.plist declares the kazini scheme (the installer does this).");
  return 0;
}

export type { LinkConfig };
