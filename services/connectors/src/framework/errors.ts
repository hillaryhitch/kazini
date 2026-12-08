/**
 * Errors with a message that is safe to return to callers (and therefore to LLMs).
 * Anything that is not a ConnectorError is reported as a generic failure.
 */
export type ConnectorErrorCode =
  | "invalid_request"
  | "invalid_input"
  | "not_found"
  | "credential_missing"
  | "credential_mismatch"
  | "blocked"
  | "timeout"
  | "rate_limited"
  | "upstream_error"
  | "response_too_large"
  | "not_configured"
  | "unsupported"
  | "internal";

export class ConnectorError extends Error {
  readonly code: ConnectorErrorCode;
  readonly status?: number;
  readonly details?: unknown;

  constructor(code: ConnectorErrorCode, message: string, opts: { status?: number; details?: unknown; cause?: unknown } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "ConnectorError";
    this.code = code;
    this.status = opts.status;
    this.details = opts.details;
  }
}

export function isConnectorError(e: unknown): e is ConnectorError {
  return e instanceof ConnectorError;
}

/** Truncate and flatten a string for inclusion in an error message. */
export function excerpt(s: string, max = 300): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
