/**
 * The device private key and token live in the OS credential store where there is one:
 *   macOS: Keychain via `security`; Linux: Secret Service via `secret-tool`; Windows: DPAPI via PowerShell (per-user encrypted blob).
 * If none is available the fallback is a 0600 file, and the CLI says so. The OS paths shell out and are not verified on real machines here;
 * the selection logic and the file fallback are unit-tested with an injected exec.
 */
import { execFile } from "node:child_process";
import { promises as fsp } from "node:fs";
import { paths } from "./config.js";

export type Exec = (file: string, args: string[], input?: string) => Promise<{ code: number; out: string }>;
export const realExec: Exec = (file, args, input) => new Promise((resolve) => {
  const p = execFile(file, args, { timeout: 15_000 }, (err, stdout) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: String(stdout ?? "") }));
  if (input !== undefined) { p.stdin?.write(input); p.stdin?.end(); }
});

export interface KeyStore { readonly kind: "keychain" | "secret-service" | "dpapi" | "file"; get(account: string): Promise<string | null>; set(account: string, secret: string): Promise<void>; delete(account: string): Promise<void> }
const SERVICE = "kazini-link";

class Keychain implements KeyStore {
  readonly kind = "keychain" as const;
  constructor(private x: Exec) {}
  async get(a: string) { const r = await this.x("security", ["find-generic-password", "-s", SERVICE, "-a", a, "-w"]); return r.code === 0 ? r.out.trim() : null; }
  async set(a: string, s: string) { const r = await this.x("security", ["add-generic-password", "-U", "-s", SERVICE, "-a", a, "-w", s]); if (r.code) throw new Error("Could not save to the macOS Keychain"); }
  async delete(a: string) { await this.x("security", ["delete-generic-password", "-s", SERVICE, "-a", a]); }
}
class SecretService implements KeyStore {
  readonly kind = "secret-service" as const;
  constructor(private x: Exec) {}
  async get(a: string) { const r = await this.x("secret-tool", ["lookup", "service", SERVICE, "account", a]); return r.code === 0 && r.out ? r.out.trim() : null; }
  async set(a: string, s: string) { const r = await this.x("secret-tool", ["store", "--label=Kazini Link", "service", SERVICE, "account", a], s); if (r.code) throw new Error("Could not save to the Secret Service"); }
  async delete(a: string) { await this.x("secret-tool", ["clear", "service", SERVICE, "account", a]); }
}
/** Secrets are encrypted to the current Windows user with DPAPI and kept as a blob file; another user or machine cannot decrypt it. */
class Dpapi implements KeyStore {
  readonly kind = "dpapi" as const;
  constructor(private x: Exec, private dir: string) {}
  private file = (a: string) => `${paths(this.dir).secrets}.${a.replace(/[^\w.-]/g, "_")}`;
  async get(a: string) {
    let blob: string; try { blob = (await fsp.readFile(this.file(a), "utf8")).trim(); } catch { return null; }
    const r = await this.x("powershell", ["-NoProfile", "-Command", "$s=ConvertTo-SecureString $input; [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))"], blob);
    return r.code === 0 ? r.out.trim() : null;
  }
  async set(a: string, s: string) {
    const r = await this.x("powershell", ["-NoProfile", "-Command", "ConvertTo-SecureString $input -AsPlainText -Force | ConvertFrom-SecureString"], s);
    if (r.code || !r.out.trim()) throw new Error("Could not protect the key with Windows DPAPI");
    await fsp.writeFile(this.file(a), r.out.trim(), { mode: 0o600 });
  }
  async delete(a: string) { await fsp.rm(this.file(a), { force: true }); }
}
export class FileStore implements KeyStore {
  readonly kind = "file" as const;
  constructor(private dir: string) {}
  private async all(): Promise<Record<string, string>> { try { return JSON.parse(await fsp.readFile(paths(this.dir).secrets, "utf8")); } catch { return {}; } }
  async get(a: string) { return (await this.all())[a] ?? null; }
  async set(a: string, s: string) { const all = await this.all(); all[a] = s; await fsp.writeFile(paths(this.dir).secrets, JSON.stringify(all), { mode: 0o600 }); if (process.platform !== "win32") await fsp.chmod(paths(this.dir).secrets, 0o600); }
  async delete(a: string) { const all = await this.all(); delete all[a]; await fsp.writeFile(paths(this.dir).secrets, JSON.stringify(all), { mode: 0o600 }); }
}

/** Pick the strongest store that actually works here. `forceFile` is for headless servers and tests. */
export async function openKeyStore(dir: string, o: { exec?: Exec; platform?: NodeJS.Platform; forceFile?: boolean } = {}): Promise<KeyStore> {
  const x = o.exec ?? realExec; const os = o.platform ?? process.platform;
  if (o.forceFile) return new FileStore(dir);
  if (os === "darwin" && (await x("security", ["help"])).code !== 127) return new Keychain(x);
  if (os === "linux") { const r = await x("secret-tool", ["--version"]); if (r.code === 0 || r.code === 1 && /secret-tool/i.test(r.out)) return new SecretService(x); }
  if (os === "win32" && (await x("powershell", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"])).code === 0) return new Dpapi(x, dir);
  return new FileStore(dir);
}
