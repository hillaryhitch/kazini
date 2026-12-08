import { ConnectorError } from "../../framework/errors.js";
import type { ActionContext } from "../../framework/types.js";

export type SslMode = "disable" | "require" | "verify-full";

export interface DbTarget {
  host: string;
  port: number;
  database?: string;
  user?: string;
  password?: string;
  ssl: SslMode;
}

export function parseDbCredential(ctx: ActionContext, defaultPort: number, schemes: string[]): DbTarget {
  const d = ctx.credential?.data ?? {};
  let t: Partial<DbTarget> = {};
  if (d.connectionString) {
    let u: URL;
    try {
      u = new URL(d.connectionString);
    } catch {
      throw new ConnectorError("invalid_input", "connectionString is not a valid URL");
    }
    if (!schemes.includes(u.protocol)) throw new ConnectorError("invalid_input", `connectionString must start with ${schemes.join(" or ")}//`);
    const mode = u.searchParams.get("sslmode") ?? u.searchParams.get("ssl-mode") ?? undefined;
    t = {
      host: u.hostname,
      port: u.port ? Number(u.port) : defaultPort,
      database: decodeURIComponent(u.pathname.replace(/^\//, "")) || undefined,
      user: u.username ? decodeURIComponent(u.username) : undefined,
      password: u.password ? decodeURIComponent(u.password) : undefined,
      ssl: mode === "disable" || mode === "DISABLED" ? "disable" : mode === "require" || mode === "REQUIRED" ? "require" : undefined,
    };
  }
  const host = d.host || t.host;
  if (!host) throw new ConnectorError("credential_missing", 'Credential needs "host" or "connectionString"');
  assertHostBound(ctx, host);
  const port = Number(d.port || t.port || defaultPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConnectorError("invalid_input", "Invalid database port");
  const ssl = (d.ssl as SslMode | undefined) || t.ssl || "verify-full";
  if (!["disable", "require", "verify-full"].includes(ssl)) throw new ConnectorError("invalid_input", 'ssl must be "disable", "require" or "verify-full"');
  return { host, port, database: d.database || t.database, user: d.user || d.username || t.user, password: d.password || t.password, ssl };
}

/** Resolve the DB host through the egress policy and return the validated IP to connect to (pinning). */
export async function resolveDbHost(ctx: ActionContext, host: string): Promise<string> {
  const addrs = await ctx.net.resolveSafe(host);
  return addrs[0]!.address;
}

export function tlsOptions(mode: SslMode, servername: string): false | { rejectUnauthorized: boolean; servername?: string } {
  if (mode === "disable") return false;
  const isIp = /^[\d.]+$|:/.test(servername);
  return { rejectUnauthorized: mode === "verify-full", ...(isIp ? {} : { servername }) };
}

export const queryInputSchema = {
  type: "object",
  properties: {
    sql: { type: "string", minLength: 1, maxLength: 100000, description: "A single read-only statement (SELECT/WITH/VALUES/TABLE/SHOW/EXPLAIN)" },
    params: { type: "array", items: { type: ["string", "number", "boolean", "null"] }, maxItems: 100, description: "Positional parameters" },
    maxRows: { type: "integer", minimum: 1, maximum: 1000, default: 1000 },
    timeoutMs: { type: "integer", minimum: 100, maximum: 30000, default: 30000 },
  },
  required: ["sql"],
  additionalProperties: false,
} as const;

export const MAX_ROWS = 1000;
export const MAX_TIMEOUT_MS = 30_000;

/** Hard caps: whatever the caller asks for, never more than 1000 rows or 30 s. */
export function clampQuery(i: { maxRows?: number; timeoutMs?: number }): { maxRows: number; timeoutMs: number } {
  const maxRows = Math.min(Math.max(1, Math.floor(i.maxRows ?? MAX_ROWS)), MAX_ROWS);
  const timeoutMs = Math.min(Math.max(100, Math.floor(i.timeoutMs ?? MAX_TIMEOUT_MS)), MAX_TIMEOUT_MS);
  return { maxRows, timeoutMs };
}

export const writeInputSchema = {
  type: "object",
  properties: {
    sql: { type: "string", minLength: 1, maxLength: 100000, description: "ONE INSERT, UPDATE or DELETE statement (UPDATE/DELETE need a WHERE clause). Requires approval." },
    params: { type: "array", items: { type: ["string", "number", "boolean", "null"] }, maxItems: 100, description: "Positional parameters" },
    timeoutMs: { type: "integer", minimum: 100, maximum: 30000, default: 30000 },
  },
  required: ["sql"],
  additionalProperties: false,
} as const;

export interface WriteInput {
  sql: string;
  params?: Array<string | number | boolean | null>;
  timeoutMs?: number;
}

/**
 * Credential-to-host binding. The connection target always comes from the credential itself (never
 * from agent input), and when the credential declares `allowedHosts` the target must match one of
 * them, so a credential edited or copied onto another host cannot be used to reach it.
 */
export function assertHostBound(ctx: ActionContext, host: string): void {
  const raw = ctx.credential?.data?.allowedHosts ?? "";
  const allowed = raw.split(/[\s,]+/).map((h) => h.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean);
  if (!allowed.length) return;
  const h = host.toLowerCase().replace(/\.$/, "");
  const ok = allowed.some((a) => (a.startsWith("*.") ? h.endsWith(a.slice(1)) && h.length > a.length - 1 : h === a));
  if (!ok) throw new ConnectorError("blocked", `The credential may only connect to: ${allowed.join(", ")}`);
}

export const ALLOWED_HOSTS_FIELD = { key: "allowedHosts", label: "Hosts this credential may connect to (comma separated, *.example.com allowed)", secret: false, optional: true } as const;

export interface QueryInput {
  sql: string;
  params?: Array<string | number | boolean | null>;
  maxRows?: number;
  timeoutMs?: number;
}

/** Map driver errors to safe messages (driver messages are about the query, not secrets). */
export function dbError(e: unknown, label: string): ConnectorError {
  if (e instanceof ConnectorError) return e;
  const err = e as { message?: string; code?: string };
  const code = err.code ?? "";
  if (code === "57014" || code === "ETIMEOUT" || code === "ETIMEDOUT_QUERY" || code === "ORA-01013" || /ORA-01013/.test(err.message ?? "") || code === "ER_QUERY_TIMEOUT" || code === "PROTOCOL_SEQUENCE_TIMEOUT" || /timeout/i.test(err.message ?? "")) {
    return new ConnectorError("timeout", `${label} query timed out`);
  }
  if (code === "28P01" || code === "ER_ACCESS_DENIED_ERROR" || code === "28000") return new ConnectorError("upstream_error", `${label} authentication failed`);
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "ETIMEDOUT" || code === "EHOSTUNREACH") return new ConnectorError("upstream_error", `${label} connection failed (${code})`);
  const msg = (err.message ?? "query failed").split("\n")[0]!.slice(0, 300);
  return new ConnectorError("upstream_error", `${label} error${code ? ` ${code}` : ""}: ${msg}`);
}

/** Turn array-rows plus column names into objects and apply the hard row cap. */
export function shapeRows(columns: Array<{ name: string; type?: unknown }>, data: unknown[][], maxRows: number) {
  const rows = data.slice(0, maxRows).map((r) => Object.fromEntries(columns.map((c, idx) => [c.name, r[idx] ?? null])));
  return { columns, rows, rowCount: rows.length, truncated: data.length > maxRows };
}
