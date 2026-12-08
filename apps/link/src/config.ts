/** Where the companion keeps its (non-secret) settings. The private key never goes in here; see keystore.ts. */
import { promises as fsp } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";

export interface LinkConfig {
  apiBase: string; wsUrl: string; deviceId: string; serverPublicKey: string; name: string;
  /** Bearer token for the sync upload endpoint and the websocket. Lower value than the device key; stored with it. */
  tokenRef?: string;
  tlsPinSha256?: string;
  /** Refuse to auto-update past this version (pin) and the Ed25519 key that signs release manifests. */
  versionPin?: string; updatePublicKey?: string; updateUrl?: string;
  /** Address of the Kazini web app, for the tray's "Open Devices page". Default: the API address without a trailing /api. */
  webUrl?: string;
  ipcToken: string;
}

export function stateDir(env: NodeJS.ProcessEnv = process.env, os = platform(), home = homedir()): string {
  if (env.KAZINI_LINK_HOME) return env.KAZINI_LINK_HOME;
  if (os === "win32") return join(env.APPDATA ?? join(home, "AppData", "Roaming"), "KaziniLink");
  if (os === "darwin") return join(home, "Library", "Application Support", "KaziniLink");
  return join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "kazini-link");
}
/** Where "Open Devices page" goes: the configured web address, else the API address without a trailing /api. */
export function webUrlOf(c: LinkConfig): string {
  if (c.webUrl) return c.webUrl;
  try { const u = new URL(c.apiBase); u.pathname = u.pathname.replace(/\/api\/?$/, "/"); u.search = ""; return u.toString(); } catch { return c.apiBase; }
}

export const paths = (dir: string) => ({ config: join(dir, "config.json"), kill: join(dir, "KILL"), socket: process.platform === "win32" ? `\\\\.\\pipe\\kazini-link-${Buffer.from(dir).toString("hex").slice(-16)}` : join(dir, "link.sock"), secrets: join(dir, "secrets.json"), log: join(dir, "link.log") });

export async function ensureDir(dir: string) { await fsp.mkdir(dir, { recursive: true, mode: 0o700 }); if (process.platform !== "win32") await fsp.chmod(dir, 0o700); }
export async function loadConfig(dir: string): Promise<LinkConfig | null> { try { return JSON.parse(await fsp.readFile(paths(dir).config, "utf8")) as LinkConfig; } catch { return null; } }
export async function saveConfig(dir: string, c: LinkConfig) { await ensureDir(dir); await fsp.writeFile(paths(dir).config, JSON.stringify(c, null, 2), { mode: 0o600 }); }
