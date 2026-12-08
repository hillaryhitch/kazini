import { ConnectorError } from "../framework/errors.js";
import { action, bearerToken, credField, credOptional, defineConnector } from "../framework/define.js";
import type { ActionContext } from "../framework/types.js";
import { ALLOWED_HOSTS_FIELD, assertHostBound, clampQuery, queryInputSchema, shapeRows, writeInputSchema, type QueryInput, type WriteInput } from "./lib/db.js";
import { guardReadOnlySql, guardWriteSql } from "./lib/sql-guard.js";

interface DbxResponse {
  statement_id?: string;
  status?: { state?: string; error?: { message?: string } };
  manifest?: { schema?: { columns?: Array<{ name: string; type_name?: string }> }; truncated?: boolean };
  result?: { data_array?: unknown[][]; row_count?: number };
}

function workspaceHost(ctx: ActionContext): string {
  const raw = credField(ctx, "host").toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(raw)) throw new ConnectorError("invalid_input", "Invalid Databricks workspace host");
  assertHostBound(ctx, raw);
  return raw;
}

async function run(ctx: ActionContext, statement: string, params: Array<string | number | boolean | null> | undefined, rowLimit: number | undefined, timeoutMs: number): Promise<DbxResponse> {
  const host = workspaceHost(ctx);
  const headers = { authorization: `Bearer ${bearerToken(ctx)}` };
  const d = ctx.credential?.data ?? {};
  const describeError = (data: unknown) => (data as { message?: string } | undefined)?.message;
  const base = `https://${host}/api/2.0/sql/statements`;
  const waitSec = Math.min(50, Math.max(5, Math.ceil(timeoutMs / 1000)));
  const typeName = (v: unknown) => (typeof v === "number" ? (Number.isInteger(v) ? "BIGINT" : "DOUBLE") : typeof v === "boolean" ? "BOOLEAN" : "STRING");
  let res = await ctx.http.request<DbxResponse>({
    method: "POST", url: base, headers, serviceName: "Databricks", describeError,
    json: {
      warehouse_id: credField(ctx, "warehouseId"),
      statement,
      wait_timeout: `${waitSec}s`,
      on_wait_timeout: "CANCEL",
      disposition: "INLINE",
      format: "JSON_ARRAY",
      ...(rowLimit ? { row_limit: rowLimit } : {}),
      ...(d.catalog ? { catalog: d.catalog } : {}),
      ...(d.schema ? { schema: d.schema } : {}),
      ...(params?.length ? { parameters: params.map((v) => ({ value: v === null ? null : String(v), type: typeName(v) })) } : {}),
    },
  });
  const deadline = Date.now() + timeoutMs;
  while (res.data.status?.state === "PENDING" || res.data.status?.state === "RUNNING") {
    if (Date.now() > deadline || !res.data.statement_id) {
      if (res.data.statement_id) await ctx.http.request({ method: "POST", url: `${base}/${encodeURIComponent(res.data.statement_id)}/cancel`, headers, serviceName: "Databricks", throwOnHttpError: false }).catch(() => undefined);
      throw new ConnectorError("timeout", "Databricks query timed out");
    }
    await new Promise((r) => setTimeout(r, 500));
    res = await ctx.http.request<DbxResponse>({ url: `${base}/${encodeURIComponent(res.data.statement_id)}`, headers, serviceName: "Databricks", describeError });
  }
  const st = res.data.status;
  if (st?.state === "CANCELED" || st?.state === "CLOSED") throw new ConnectorError("timeout", "Databricks query timed out or was cancelled");
  if (st?.state === "FAILED") throw new ConnectorError("upstream_error", `Databricks error: ${(st.error?.message ?? "statement failed").split("\n")[0]!.slice(0, 300)}`);
  return res.data;
}

export default defineConnector({
  key: "databricks",
  name: "Databricks SQL",
  category: "database",
  icon: "databricks",
  description: "Query a Databricks SQL warehouse read-only by default (SELECT-only guard, 30 s timeout, 1000-row cap); writes are a separate approval-gated action. Use a token with read-only grants.",
  auth: {
    type: "custom",
    fields: [
      { key: "host", label: "Workspace host (adb-123.4.azuredatabricks.net)", secret: false },
      { key: "token", label: "Personal access token", secret: true },
      { key: "warehouseId", label: "SQL warehouse id", secret: false },
      { key: "catalog", label: "Catalog", secret: false, optional: true },
      { key: "schema", label: "Schema", secret: false, optional: true },
      ALLOWED_HOSTS_FIELD,
    ],
  },
  actions: {
    query: action<QueryInput>(
      { name: "Read-only query", description: "Execute one SELECT-style statement with ? parameters and return rows.", risk: "low", inputSchema: queryInputSchema as unknown as Record<string, unknown> },
      async (ctx, i) => {
        const guard = guardReadOnlySql(i.sql, "databricks");
        const { maxRows, timeoutMs } = clampQuery(i);
        const r = await run(ctx, guard.sql, i.params, maxRows + 1, timeoutMs);
        const cols = (r.manifest?.schema?.columns ?? []).map((c) => ({ name: c.name, type: c.type_name }));
        const out = shapeRows(cols, r.result?.data_array ?? [], maxRows);
        return { ...out, truncated: out.truncated || Boolean(r.manifest?.truncated) };
      },
    ),
    execute: action<WriteInput>(
      { name: "Write (needs approval)", description: "Run ONE INSERT/UPDATE/DELETE with ? parameters. UPDATE and DELETE need a WHERE clause. High risk: an admin approves each run.", risk: "high", inputSchema: writeInputSchema as unknown as Record<string, unknown> },
      async (ctx, i) => {
        const guard = guardWriteSql(i.sql, "databricks");
        const { timeoutMs } = clampQuery(i);
        const r = await run(ctx, guard.sql, i.params, undefined, timeoutMs);
        const first = r.result?.data_array?.[0]?.[0];
        return { verb: guard.verb, rowCount: Number(first ?? r.result?.row_count ?? 0) };
      },
    ),
  },
});
