import { ConnectorError } from "../framework/errors.js";
import { action, credOptional, defineConnector } from "../framework/define.js";
import type { ActionContext } from "../framework/types.js";
import { clampQuery, queryInputSchema, writeInputSchema, type QueryInput, type WriteInput } from "./lib/db.js";
import { guardReadOnlySql, guardWriteSql } from "./lib/sql-guard.js";
import { googleAccessToken, serviceAccount } from "./lib/google-auth.js";

const API = "https://bigquery.googleapis.com/bigquery/v2";
const SCOPE_READ = "https://www.googleapis.com/auth/bigquery.readonly";
const SCOPE_WRITE = "https://www.googleapis.com/auth/bigquery";
const DEFAULT_MAX_BYTES = "1000000000";

interface BqField { name: string; type?: string }
interface BqResponse {
  jobComplete?: boolean;
  jobReference?: { jobId: string; location?: string; projectId?: string };
  schema?: { fields?: BqField[] };
  rows?: Array<{ f: Array<{ v: unknown }> }>;
  totalRows?: string;
  numDmlAffectedRows?: string;
  pageToken?: string;
}

async function accessToken(ctx: ActionContext, write: boolean): Promise<string> {
  // Read-only queries use the bigquery.readonly scope, so Google itself rejects writes even if the guard were bypassed.
  return googleAccessToken(ctx, write ? SCOPE_WRITE : SCOPE_READ);
}

function projectId(ctx: ActionContext): string {
  const id = credOptional(ctx, "projectId") ?? serviceAccount(ctx)?.project_id;
  if (!id || !/^[a-z][a-z0-9:.-]{4,}$/i.test(id)) throw new ConnectorError("credential_missing", 'Credential field "projectId" is required');
  return id;
}

function queryParams(params: Array<string | number | boolean | null> | undefined) {
  return (params ?? []).map((v) => ({
    parameterType: { type: typeof v === "number" ? (Number.isInteger(v) ? "INT64" : "FLOAT64") : typeof v === "boolean" ? "BOOL" : "STRING" },
    parameterValue: { value: v === null ? null : String(v) },
  }));
}

async function runQuery(ctx: ActionContext, sql: string, params: Array<string | number | boolean | null> | undefined, maxRows: number, timeoutMs: number, write: boolean): Promise<BqResponse> {
  const token = await accessToken(ctx, write);
  const headers = { authorization: `Bearer ${token}` };
  const project = encodeURIComponent(projectId(ctx));
  const describeError = (data: unknown) => (data as { error?: { message?: string } } | undefined)?.error?.message;
  const location = credOptional(ctx, "location");
  let res = await ctx.http.request<BqResponse>({
    method: "POST", url: `${API}/projects/${project}/queries`, headers, serviceName: "BigQuery", describeError,
    json: {
      query: sql, useLegacySql: false, maxResults: maxRows + 1, timeoutMs,
      jobTimeoutMs: String(timeoutMs),
      maximumBytesBilled: credOptional(ctx, "maxBytesBilled") ?? DEFAULT_MAX_BYTES,
      ...(location ? { location } : {}),
      ...(params?.length ? { parameterMode: "POSITIONAL", queryParameters: queryParams(params) } : {}),
    },
  });
  const deadline = Date.now() + timeoutMs;
  while (res.data.jobComplete === false && res.data.jobReference) {
    if (Date.now() > deadline) {
      const ref = res.data.jobReference;
      await ctx.http.request({ method: "POST", url: `${API}/projects/${project}/jobs/${encodeURIComponent(ref.jobId)}/cancel`, query: ref.location ? { location: ref.location } : undefined, headers, serviceName: "BigQuery", throwOnHttpError: false }).catch(() => undefined);
      throw new ConnectorError("timeout", "BigQuery query timed out");
    }
    const ref = res.data.jobReference;
    res = await ctx.http.request<BqResponse>({
      url: `${API}/projects/${project}/queries/${encodeURIComponent(ref.jobId)}`, headers, serviceName: "BigQuery", describeError,
      query: { maxResults: maxRows + 1, timeoutMs: Math.max(1000, deadline - Date.now()), ...(ref.location ? { location: ref.location } : {}) },
    });
  }
  return res.data;
}

export default defineConnector({
  key: "bigquery",
  name: "Google BigQuery",
  category: "database",
  icon: "googlebigquery",
  description: "Query BigQuery read-only by default (read-only OAuth scope, SELECT-only guard, 30 s timeout, 1000-row cap, 1 GB billing cap); writes are a separate approval-gated action.",
  auth: {
    type: "custom",
    fields: [
      { key: "projectId", label: "Project id", secret: false, optional: true },
      { key: "serviceAccountJson", label: "Service account key (JSON)", secret: true, optional: true },
      { key: "accessToken", label: "OAuth access token (alternative to a service account)", secret: true, optional: true },
      { key: "location", label: "Dataset location (e.g. US, EU)", secret: false, optional: true },
      { key: "maxBytesBilled", label: "Max bytes billed per query (default 1000000000)", secret: false, optional: true },
    ],
  },
  actions: {
    query: action<QueryInput>(
      { name: "Read-only query", description: "Execute one GoogleSQL SELECT with ? parameters and return rows.", risk: "low", inputSchema: queryInputSchema as unknown as Record<string, unknown> },
      async (ctx, i) => {
        const guard = guardReadOnlySql(i.sql, "bigquery");
        const { maxRows, timeoutMs } = clampQuery(i);
        const r = await runQuery(ctx, guard.sql, i.params, maxRows, timeoutMs, false);
        const fields = r.schema?.fields ?? [];
        const raw = (r.rows ?? []).map((row) => row.f.map((c) => c.v));
        const rows = raw.slice(0, maxRows).map((row) => Object.fromEntries(fields.map((f, idx) => [f.name, row[idx] ?? null])));
        return { columns: fields.map((f) => ({ name: f.name, type: f.type })), rows, rowCount: rows.length, truncated: raw.length > maxRows || Boolean(r.pageToken) };
      },
    ),
    execute: action<WriteInput>(
      { name: "Write (needs approval)", description: "Run ONE INSERT/UPDATE/DELETE with ? parameters. UPDATE and DELETE need a WHERE clause. High risk: an admin approves each run.", risk: "high", inputSchema: writeInputSchema as unknown as Record<string, unknown> },
      async (ctx, i) => {
        const guard = guardWriteSql(i.sql, "bigquery");
        const { timeoutMs } = clampQuery(i);
        const r = await runQuery(ctx, guard.sql, i.params, 1, timeoutMs, true);
        return { verb: guard.verb, rowCount: Number(r.numDmlAffectedRows ?? 0) };
      },
    ),
  },
});
