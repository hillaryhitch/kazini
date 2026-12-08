import { createHash, createPublicKey } from "node:crypto";
import { ConnectorError } from "../framework/errors.js";
import { action, bearerToken, credOptional, defineConnector } from "../framework/define.js";
import type { ActionContext } from "../framework/types.js";
import { ALLOWED_HOSTS_FIELD, assertHostBound, clampQuery, queryInputSchema, shapeRows, writeInputSchema, type QueryInput, type WriteInput } from "./lib/db.js";
import { guardReadOnlySql, guardWriteSql } from "./lib/sql-guard.js";
import { signRs256Jwt } from "./lib/util.js";

interface SfResponse {
  code?: string;
  message?: string;
  statementHandle?: string;
  data?: unknown[][];
  resultSetMetaData?: { numRows?: number; rowType?: Array<{ name: string; type?: string }>; partitionInfo?: unknown[] };
  stats?: { numRowsInserted?: number; numRowsUpdated?: number; numRowsDeleted?: number };
}

function accountHost(ctx: ActionContext): string {
  const raw = (credOptional(ctx, "account") ?? "").toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!raw) throw new ConnectorError("credential_missing", 'Credential field "account" is required (e.g. xy12345.eu-west-1)');
  const host = raw.endsWith(".snowflakecomputing.com") ? raw : `${raw}.snowflakecomputing.com`;
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(host)) throw new ConnectorError("invalid_input", "Invalid Snowflake account identifier");
  assertHostBound(ctx, host);
  return host;
}

/** Key-pair auth: JWT per Snowflake's SQL API spec (iss = ACCOUNT.USER.SHA256:<public key fingerprint>). */
function keyPairJwt(ctx: ActionContext): string {
  const account = (credOptional(ctx, "account") ?? "").toUpperCase().replace(/\.SNOWFLAKECOMPUTING\.COM$/, "").split(".")[0]!;
  const user = (credOptional(ctx, "user") ?? "").toUpperCase();
  const pem = credOptional(ctx, "privateKey");
  if (!account || !user || !pem) throw new ConnectorError("credential_missing", 'Key-pair auth needs "account", "user" and "privateKey"');
  let fp: string;
  try {
    const der = createPublicKey(pem.replace(/\\n/g, "\n")).export({ type: "spki", format: "der" });
    fp = `SHA256:${createHash("sha256").update(der).digest("base64")}`;
  } catch {
    throw new ConnectorError("credential_mismatch", "privateKey is not a valid unencrypted PEM key");
  }
  const now = Math.floor(Date.now() / 1000);
  return signRs256Jwt(pem, {}, { iss: `${account}.${user}.${fp}`, sub: `${account}.${user}`, iat: now, exp: now + 3000 });
}

function authHeaders(ctx: ActionContext): Record<string, string> {
  if (credOptional(ctx, "token", "accessToken")) {
    const type = (credOptional(ctx, "tokenType") ?? "PROGRAMMATIC_ACCESS_TOKEN").toUpperCase();
    if (!["PROGRAMMATIC_ACCESS_TOKEN", "OAUTH"].includes(type)) throw new ConnectorError("invalid_input", "tokenType must be PROGRAMMATIC_ACCESS_TOKEN or OAUTH");
    return { authorization: `Bearer ${bearerToken(ctx)}`, "x-snowflake-authorization-token-type": type };
  }
  return { authorization: `Bearer ${keyPairJwt(ctx)}`, "x-snowflake-authorization-token-type": "KEYPAIR_JWT" };
}

type Bind = { type: string; value: string | null };
function bindings(params: Array<string | number | boolean | null> | undefined): Record<string, Bind> | undefined {
  if (!params?.length) return undefined;
  return Object.fromEntries(
    params.map((v, idx) => [
      String(idx + 1),
      { type: typeof v === "number" ? (Number.isInteger(v) ? "FIXED" : "REAL") : typeof v === "boolean" ? "BOOLEAN" : "TEXT", value: v === null ? null : String(v) },
    ]),
  );
}

async function run(ctx: ActionContext, statement: string, params: Array<string | number | boolean | null> | undefined, timeoutMs: number): Promise<SfResponse> {
  const host = accountHost(ctx);
  const headers = { ...authHeaders(ctx), accept: "application/json", "user-agent": "kazini-connectors" };
  const d = ctx.credential?.data ?? {};
  const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
  const base = `https://${host}/api/v2/statements`;
  const describeError = (data: unknown) => (data as SfResponse | undefined)?.message;
  let res = await ctx.http.request<SfResponse>({
    method: "POST", url: base, headers, serviceName: "Snowflake", describeError,
    json: {
      statement,
      timeout: timeoutSec,
      ...(d.database ? { database: d.database } : {}),
      ...(d.schema ? { schema: d.schema } : {}),
      ...(d.warehouse ? { warehouse: d.warehouse } : {}),
      ...(d.role ? { role: d.role } : {}),
      ...(bindings(params) ? { bindings: bindings(params) } : {}),
      parameters: { MULTI_STATEMENT_COUNT: "1", STATEMENT_TIMEOUT_IN_SECONDS: String(timeoutSec) },
    },
  });
  const deadline = Date.now() + timeoutMs;
  while (res.status === 202 && res.data.statementHandle) {
    if (Date.now() > deadline) {
      await ctx.http.request({ method: "POST", url: `${base}/${encodeURIComponent(res.data.statementHandle)}/cancel`, headers, serviceName: "Snowflake", throwOnHttpError: false }).catch(() => undefined);
      throw new ConnectorError("timeout", "Snowflake query timed out");
    }
    await new Promise((r) => setTimeout(r, 500));
    res = await ctx.http.request<SfResponse>({ url: `${base}/${encodeURIComponent(res.data.statementHandle)}`, headers, serviceName: "Snowflake", describeError });
  }
  return res.data;
}

export default defineConnector({
  key: "snowflake",
  name: "Snowflake",
  category: "database",
  icon: "snowflake",
  description: "Query Snowflake read-only by default over the SQL API (SELECT-only guard, 30 s timeout, 1000-row cap); writes are a separate approval-gated action. Use a read-only role.",
  auth: {
    type: "custom",
    fields: [
      { key: "account", label: "Account identifier (e.g. xy12345.eu-west-1)", secret: false },
      { key: "token", label: "Programmatic access token or OAuth token (or use a key pair below)", secret: true, optional: true },
      { key: "tokenType", label: "PROGRAMMATIC_ACCESS_TOKEN (default) | OAUTH", secret: false, optional: true },
      { key: "user", label: "User (key-pair auth)", secret: false, optional: true },
      { key: "privateKey", label: "Private key PEM (key-pair auth)", secret: true, optional: true },
      { key: "role", label: "Role (use a read-only role)", secret: false, optional: true },
      { key: "warehouse", label: "Warehouse", secret: false, optional: true },
      { key: "database", label: "Database", secret: false, optional: true },
      { key: "schema", label: "Schema", secret: false, optional: true },
      ALLOWED_HOSTS_FIELD,
    ],
  },
  actions: {
    query: action<QueryInput>(
      { name: "Read-only query", description: "Execute one SELECT-style statement with ? parameters and return rows.", risk: "low", inputSchema: queryInputSchema as unknown as Record<string, unknown> },
      async (ctx, i) => {
        const guard = guardReadOnlySql(i.sql, "snowflake");
        const { maxRows, timeoutMs } = clampQuery(i);
        const r = await run(ctx, guard.sql, i.params, timeoutMs);
        const cols = (r.resultSetMetaData?.rowType ?? []).map((c) => ({ name: c.name, type: c.type }));
        const data = r.data ?? [];
        const out = shapeRows(cols, data, maxRows);
        // Only the first result partition is read; more partitions than that also means truncated.
        const more = (r.resultSetMetaData?.partitionInfo?.length ?? 1) > 1 || (r.resultSetMetaData?.numRows ?? 0) > data.length;
        return { ...out, truncated: out.truncated || more };
      },
    ),
    execute: action<WriteInput>(
      { name: "Write (needs approval)", description: "Run ONE INSERT/UPDATE/DELETE with ? parameters. UPDATE and DELETE need a WHERE clause. High risk: an admin approves each run.", risk: "high", inputSchema: writeInputSchema as unknown as Record<string, unknown> },
      async (ctx, i) => {
        const guard = guardWriteSql(i.sql, "snowflake");
        const { timeoutMs } = clampQuery(i);
        const r = await run(ctx, guard.sql, i.params, timeoutMs);
        const st = r.stats ?? {};
        return { verb: guard.verb, rowCount: (st.numRowsInserted ?? 0) + (st.numRowsUpdated ?? 0) + (st.numRowsDeleted ?? 0) };
      },
    ),
  },
});
