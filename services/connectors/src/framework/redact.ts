import type { SafeLogger } from "./types.js";

const SENSITIVE_KEY = /(authorization|password|passwd|secret|token|api[-_]?key|apikey|credential|cookie|passkey|private[-_]?key|signature)/i;
export const REDACTED = "[REDACTED]";

/** Replace every occurrence of any secret value in a string. */
export function scrubString(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s.length < 6) continue;
    if (out.includes(s)) out = out.split(s).join(REDACTED);
  }
  return out;
}

/** Deep-redact sensitive keys and secret values in arbitrary data (for logs). */
export function redactData(value: unknown, secrets: string[], depth = 0): unknown {
  if (depth > 6) return "[…]";
  if (typeof value === "string") return scrubString(value, secrets);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactData(v, secrets, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redactData(v, secrets, depth + 1);
    return out;
  }
  return value;
}

export interface BaseLogger {
  debug(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export function makeSafeLogger(base: BaseLogger, secrets: string[], bindings: Record<string, unknown>): SafeLogger {
  const emit = (level: keyof BaseLogger) => (msg: string, data?: Record<string, unknown>) =>
    base[level]({ ...bindings, ...((data ? redactData(data, secrets) : {}) as object) }, scrubString(msg, secrets));
  return { debug: emit("debug"), info: emit("info"), warn: emit("warn"), error: emit("error") };
}

export const noopLogger: BaseLogger = { debug() {}, info() {}, warn() {}, error() {} };
