/** Spawn the Freehand CLI for one headless run: minimal env, own process group, resource limits, wall-clock cap. */
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import type { HandsfreeConfig } from "../config.js";

export interface RunProcessOptions {
  bin: string;
  cwd: string;
  env: Record<string, string>;
  /** The task, sent on stdin (`-p -`), so it never appears in the process list. */
  message: string;
  wallClockMs: number;
  uid?: number;
  gid?: number;
  onLine(line: string): void;
  onStderr(chunk: string): void;
  onStart?(kill: (reason: string) => void): void;
}
export interface RunProcessResult { exitCode: number | null; signal: string | null; killedReason: string | null; stderrTail: string; durationMs: number }

const LIMITS = "ulimit -c 0; ulimit -n 2048 2>/dev/null; ulimit -f 1048576 2>/dev/null;";

export function resolveBin(hf: Pick<HandsfreeConfig, "bin">, fakeLlm: boolean): string {
  if (hf.bin) return hf.bin;
  if (fakeLlm) {
    const p = resolve(dirname(fileURLToPath(import.meta.url)), "../../bin/fake-freehand.mjs");
    if (existsSync(p)) return p;
  }
  return "freehand";
}

export function runFreehandProcess(o: RunProcessOptions): Promise<RunProcessResult> {
  return new Promise((resolveP) => {
    const t0 = Date.now();
    const child = spawn("/bin/sh", ["-c", `${LIMITS} exec "$0" "$@"`, o.bin, "-p", "-", "--json"], {
      cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], detached: true,
      ...(o.uid !== undefined ? { uid: o.uid } : {}), ...(o.gid !== undefined ? { gid: o.gid } : {}),
    });
    let killedReason: string | null = null;
    let stderrTail = "";
    const killGroup = (reason: string) => {
      if (killedReason) return;
      killedReason = reason;
      try { if (child.pid) process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ }
      setTimeout(() => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }, 3000).unref();
    };
    o.onStart?.(killGroup);
    const timer = setTimeout(() => killGroup("wall_clock"), o.wallClockMs);
    child.stdin.on("error", () => undefined);
    child.stdin.end(o.message);
    let buf = "";
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); o.onLine(line); }
      if (buf.length > 4 * 1024 * 1024) buf = buf.slice(-1024 * 1024);
    });
    child.stderr.on("data", (d: Buffer) => { const s = d.toString("utf8"); stderrTail = (stderrTail + s).slice(-4000); o.onStderr(s); });
    child.on("error", (e) => { clearTimeout(timer); resolveP({ exitCode: null, signal: null, killedReason: killedReason ?? `spawn_failed: ${e.message}`, stderrTail, durationMs: Date.now() - t0 }); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (buf.trim()) o.onLine(buf);
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* none left */ }
      resolveP({ exitCode: code, signal, killedReason, stderrTail, durationMs: Date.now() - t0 });
    });
  });
}

const versions = new Map<string, Promise<string>>();
/** `freehand --version` prints "freehand 0.1.3"; the last word is the version. Cached per binary. */
export function cliVersion(bin: string, extraEnv: Record<string, string> = {}): Promise<string> {
  const key = `${bin}\u0000${JSON.stringify(extraEnv)}`;
  let p = versions.get(key);
  if (!p) {
    p = new Promise<string>((res, rej) => {
      const c = spawn(bin, ["--version"], { env: { PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, HOME: "/tmp", ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      c.stdout.on("data", (d: Buffer) => (out += d));
      c.on("error", (e) => rej(e));
      c.on("close", () => (out.trim() ? res(out.trim().split(/\s+/).pop()!) : rej(new Error("freehand --version printed nothing"))));
      setTimeout(() => { c.kill("SIGKILL"); rej(new Error("freehand --version timed out")); }, 15_000).unref();
    });
    versions.set(key, p);
    p.catch(() => versions.delete(key));
  }
  return p;
}
