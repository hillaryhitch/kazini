/**
 * code.js sandbox: user code runs in a fresh V8 isolate (isolated-vm) per execution.
 * - memory limit 64MB, wall/cpu timeout (default 1s, max 10s)
 * - no require/process/network/fs: the isolate only has the JS built-ins plus a JSON input string
 * - data crosses the boundary as JSON strings only (no host references are ever passed in)
 */
import ivm from "isolated-vm";

export const CODE_MAX_BYTES = 64 * 1024;
export const CODE_OUTPUT_MAX_BYTES = 1024 * 1024;

export interface SandboxResult {
  ok: boolean;
  output?: unknown;
  logs: string[];
  error?: string;
}

const BOOTSTRAP = `
"use strict";
const __logs = [];
const __fmt = (a) => { try { return typeof a === "string" ? a : JSON.stringify(a); } catch { return String(a); } };
globalThis.console = Object.freeze({
  log: (...a) => { if (__logs.length < 100) __logs.push(a.map(__fmt).join(" ").slice(0, 2000)); },
  warn: (...a) => { if (__logs.length < 100) __logs.push(a.map(__fmt).join(" ").slice(0, 2000)); },
  error: (...a) => { if (__logs.length < 100) __logs.push(a.map(__fmt).join(" ").slice(0, 2000)); },
});
delete globalThis.eval;
globalThis.__logs = __logs;
`;

export async function runUserCode(code: string, input: unknown, opts: { timeoutMs?: number; memoryMb?: number } = {}): Promise<SandboxResult> {
  if (typeof code !== "string" || !code.trim()) return { ok: false, logs: [], error: "code is empty" };
  if (Buffer.byteLength(code) > CODE_MAX_BYTES) return { ok: false, logs: [], error: "code exceeds 64KB" };
  const timeout = Math.min(10_000, Math.max(10, opts.timeoutMs ?? 1_000));
  const isolate = new ivm.Isolate({ memoryLimit: Math.min(128, Math.max(8, opts.memoryMb ?? 64)) });
  try {
    const context = await isolate.createContext();
    await context.eval(BOOTSTRAP, { timeout });
    await context.global.set("__input", JSON.stringify(input ?? null));
    // The user's code is the body of a function receiving $input/$json/items; it must `return` a JSON value.
    const wrapped = `(async function(){
      "use strict";
      const $input = JSON.parse(__input);
      const $json = $input && typeof $input === "object" && "json" in $input ? $input.json : $input;
      const items = Array.isArray($json) ? $json : [$json];
      const __result = await (async function($input, $json, items){ ${code}\n })($input, $json, items);
      return JSON.stringify({ r: __result === undefined ? null : __result, logs: __logs });
    })()`;
    const script = await isolate.compileScript(wrapped);
    let timer: NodeJS.Timeout | undefined;
    const hostDeadline = new Promise<never>((_r, reject) => {
      timer = setTimeout(() => {
        if (!isolate.isDisposed) isolate.dispose();
        reject(new Error("Script execution timed out."));
      }, timeout + 50);
    });
    let raw: unknown;
    try {
      raw = await Promise.race([script.run(context, { timeout, promise: true, copy: true } as never), hostDeadline]);
    } finally {
      clearTimeout(timer);
    }
    if (typeof raw !== "string") return { ok: false, logs: [], error: "code did not return a JSON-serialisable value" };
    if (Buffer.byteLength(raw) > CODE_OUTPUT_MAX_BYTES) return { ok: false, logs: [], error: "code output exceeds 1MB" };
    const parsed = JSON.parse(raw) as { r: unknown; logs: string[] };
    return { ok: true, output: parsed.r, logs: parsed.logs ?? [] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const friendly = /timed out/i.test(msg)
      ? `code timed out after ${timeout}ms`
      : /memory limit/i.test(msg)
        ? "code exceeded the 64MB memory limit"
        : msg.slice(0, 1000);
    return { ok: false, logs: [], error: friendly };
  } finally {
    if (!isolate.isDisposed) isolate.dispose();
  }
}
