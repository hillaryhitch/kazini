import { Connection, Request, TYPES } from "tedious";
import { ConnectorError } from "../framework/errors.js";
import { action, defineConnector } from "../framework/define.js";
import { ALLOWED_HOSTS_FIELD, clampQuery, dbError, parseDbCredential, queryInputSchema, resolveDbHost, writeInputSchema, type QueryInput, type WriteInput } from "./lib/db.js";
import { guardReadOnlySql, guardWriteSql } from "./lib/sql-guard.js";

type Param = string | number | boolean | null;

function typeOf(v: Param) {
  if (typeof v === "number") return Number.isInteger(v) && Math.abs(v) < 2 ** 31 ? TYPES.Int : TYPES.Float;
  if (typeof v === "boolean") return TYPES.Bit;
  return TYPES.NVarChar;
}

/** `?` placeholders become @p1..@pn so callers use the same positional style as the other SQL connectors. */
function bindParams(sql: string, params: Param[] | undefined, request: Request): string {
  let n = 0;
  const out = sql.replace(/\?/g, () => `@p${++n}`);
  if (n !== (params?.length ?? 0)) throw new ConnectorError("invalid_input", `SQL has ${n} "?" placeholders but ${params?.length ?? 0} params were given`);
  (params ?? []).forEach((v, idx) => request.addParameter(`p${idx + 1}`, typeOf(v), v));
  return out;
}

async function open(ctx: Parameters<typeof parseDbCredential>[0], timeoutMs: number): Promise<Connection> {
  const target = parseDbCredential(ctx, 1433, ["mssql:", "sqlserver:"]);
  const ip = await resolveDbHost(ctx, target.host);
  const conn = new Connection({
    server: ip,
    authentication: { type: "default", options: { userName: target.user, password: target.password } },
    options: {
      port: target.port,
      database: target.database,
      encrypt: target.ssl !== "disable",
      trustServerCertificate: target.ssl !== "verify-full",
      serverName: target.host,
      readOnlyIntent: true,
      requestTimeout: timeoutMs,
      connectTimeout: 10_000,
      rowCollectionOnRequestCompletion: false,
      useUTC: true,
      appName: "kazini-connectors",
    },
  });
  await new Promise<void>((resolve, reject) => {
    conn.once("connect", (err) => (err ? reject(err) : resolve()));
    conn.connect();
  });
  return conn;
}

export default defineConnector({
  key: "mssql",
  name: "Microsoft SQL Server",
  category: "database",
  icon: "microsoftsqlserver",
  description: "Query SQL Server / Azure SQL read-only by default (SELECT-only guard, read-intent connection, 30 s timeout, 1000-row cap); writes are a separate approval-gated action.",
  auth: {
    type: "custom",
    fields: [
      { key: "connectionString", label: "Connection string mssql://user:pass@host:1433/db (or use the fields below)", secret: true, optional: true },
      { key: "host", label: "Host", secret: false, optional: true },
      { key: "port", label: "Port (1433)", secret: false, optional: true },
      { key: "database", label: "Database", secret: false, optional: true },
      { key: "user", label: "User (use a db_datareader-only login)", secret: false, optional: true },
      { key: "password", label: "Password", secret: true, optional: true },
      { key: "ssl", label: "TLS: verify-full (default) | require | disable", secret: false, optional: true },
      ALLOWED_HOSTS_FIELD,
    ],
  },
  actions: {
    query: action<QueryInput>(
      {
        name: "Read-only query",
        description: "Execute one SELECT-style statement with ? parameters and return rows.",
        risk: "low",
        inputSchema: queryInputSchema as unknown as Record<string, unknown>,
      },
      async (ctx, i) => {
        const guard = guardReadOnlySql(i.sql, "tsql");
        const { maxRows, timeoutMs } = clampQuery(i);
        let conn: Connection | undefined;
        try {
          conn = await open(ctx, timeoutMs);
          const c = conn;
          const rows: Array<Record<string, unknown>> = [];
          let columns: Array<{ name: string }> = [];
          let truncated = false;
          await new Promise<void>((resolve, reject) => {
            const req = new Request("", (err) => (err && !truncated ? reject(err) : resolve()));
            req.sqlTextOrProcedure = bindParams(guard.sql, i.params, req);
            req.on("columnMetadata", (cols) => {
              columns = (Array.isArray(cols) ? cols : Object.values(cols)).map((m) => ({ name: m.colName }));
            });
            req.on("row", (cells) => {
              if (rows.length >= maxRows) {
                truncated = true;
                c.cancel();
                return;
              }
              const o: Record<string, unknown> = {};
              for (const cell of cells as Array<{ metadata: { colName: string }; value: unknown }>) o[cell.metadata.colName] = cell.value;
              rows.push(o);
            });
            c.execSql(req);
          });
          return { columns, rows, rowCount: rows.length, truncated };
        } catch (e) {
          throw dbError(e, "SQL Server");
        } finally {
          conn?.close();
        }
      },
    ),
    execute: action<WriteInput>(
      {
        name: "Write (needs approval)",
        description: "Run ONE INSERT/UPDATE/DELETE with ? parameters inside a transaction. UPDATE and DELETE need a WHERE clause. High risk: an admin approves each run.",
        risk: "high",
        inputSchema: writeInputSchema as unknown as Record<string, unknown>,
      },
      async (ctx, i) => {
        const guard = guardWriteSql(i.sql, "tsql");
        const { timeoutMs } = clampQuery(i);
        let conn: Connection | undefined;
        try {
          conn = await open(ctx, timeoutMs);
          const c = conn;
          const rowCount = await new Promise<number>((resolve, reject) => {
            const req = new Request("", (err, n) => (err ? reject(err) : resolve(n ?? 0)));
            const body = bindParams(guard.sql, i.params, req);
            req.sqlTextOrProcedure = `SET XACT_ABORT ON; BEGIN TRAN; ${body}; COMMIT TRAN;`;
            c.execSql(req);
          });
          return { verb: guard.verb, rowCount };
        } catch (e) {
          throw dbError(e, "SQL Server");
        } finally {
          conn?.close();
        }
      },
    ),
  },
});
