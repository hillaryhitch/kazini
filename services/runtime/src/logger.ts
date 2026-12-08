import { pino, type Logger } from "pino";

/** Paths that must never reach logs. Credentials and tokens are redacted wherever they appear. */
export const REDACT_PATHS = [
  "credential", "*.credential", "*.*.credential",
  "secret", "*.secret", "*.*.secret",
  "password", "*.password", "*.*.password",
  "token", "*.token", "apiKey", "*.apiKey", "*.*.apiKey",
  "authorization", "*.authorization", "headers.authorization", "*.headers.authorization",
  "headers[\"x-kz-internal-token\"]", "*.headers[\"x-kz-internal-token\"]",
  "internalToken", "*.internalToken",
  "data.data", "*.data.data",
];

export function createLogger(level = process.env.LOG_LEVEL || "info"): Logger {
  return pino({
    name: "kazini-runtime",
    level,
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    base: { service: "runtime" },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

export type { Logger };
