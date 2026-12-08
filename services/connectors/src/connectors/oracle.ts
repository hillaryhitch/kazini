import oracledb from "oracledb";
import { ConnectorError } from "../framework/errors.js";
import { action, defineConnector } from "../framework/define.js";
import { ALLOWED_HOSTS_FIELD, clampQuery, dbError, parseDbCredential, queryInputSchema, resolveDbHost, shapeRows, writeInputSchema, type QueryInput, type WriteInput } from "./lib/db.js";
import { guardReadOnlySql, guardWriteSql } from "./lib/sql-guard.js";

/** `?` placeholders become :1..:n (Oracle positional binds). */
function bindPositional(sql: string, params: unknown[] | undefined): string {
  let n = 0;
  const out = sql.replace(/\?/g, () => `:${++n}`);
  if (n !== (params?.length ?? 0)) throw new ConnectorError("invalid_input", `SQL has ${n} "?" placeholders but ${params?.length ?? 0} params were given`);
  return out;
}

async function open(ctx: Parameters<typeof parseDbCredential>[0], timeoutMs: number) {
  const target = parseDbCredential(ctx, 1521, ["oracle:"]);
  const ip = await resolveDbHost(ctx, target.host);
  const service = target.database ?? ctx.credential?.data.serviceName;
  if (!service) throw new ConnectorError("credential_missing", 'Credential needs "database" (the Oracle service name)');
  const tcps = target.ssl !== "disable";
  // Thin mode (pure JavaScript): no Oracle Client libraries are needed. We connect to the validated, pinned IP.
  const connectString = `(DESCRIPTION=(ADDRESS=(PROTOCOL=${tcps ? "tcps" : "tcp"})(HOST=${ip})(PORT=${target.port}))(CONNECT_DATA=(SERVICE_NAME=${service})))`;
  const conn = await oracledb.getConnection({
    user: target.user,
    password: target.password,
    connectString,
    ...(tcps && ctx.credential?.data.serverCertDn ? { sslServerCertDN: ctx.credential.data.serverCertDn } : {}),
  } as oracledb.ConnectionAttributes);
  conn.callTimeout = timeoutMs;
  return conn;
}

export default defineConnector({
  key: "oracle",
  name: "Oracle Database",
  category: "database",
  icon: "oracle",
  description: "Query Oracle Database read-only by default (SELECT-only guard, READ ONLY transaction, 30 s call timeout, 1000-row cap); writes are a separate approval-gated action. Uses the pure-JavaScript thin driver.",
  auth: {
    type: "custom",
    fields: [
      { key: "connectionString", label: "Connection string oracle://user:pass@host:1521/SERVICE (or use the fields below)", secret: true, optional: true },
      { key: "host", label: "Host", secret: false, optional: true },
      { key: "port", label: "Port (1521)", secret: false, optional: true },
      { key: "database", label: "Service name", secret: false, optional: true },
      { key: "user", label: "User (use a read-only schema user)", secret: false, optional: true },
      { key: "password", label: "Password", secret: true, optional: true },
      { key: "ssl", label: "TLS (tcps): verify-full (default) | require | disable", secret: false, optional: true },
      { key: "serverCertDn", label: "Expected server certificate DN (recommended with TLS)", secret: false, optional: true },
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
        const guard = guardReadOnlySql(i.sql, "oracle");
        const { maxRows, timeoutMs } = clampQuery(i);
        let conn: oracledb.Connection | undefined;
        try {
          conn = await open(ctx, timeoutMs);
          await conn.execute("SET TRANSACTION READ ONLY");
          const r = await conn.execute(bindPositional(guard.sql, i.params), (i.params ?? []) as oracledb.BindParameters, {
            outFormat: oracledb.OUT_FORMAT_ARRAY,
            maxRows: maxRows + 1,
          });
          await conn.rollback().catch(() => undefined);
          const columns = (r.metaData ?? []).map((m) => ({ name: m.name }));
          return shapeRows(columns, (r.rows ?? []) as unknown[][], maxRows);
        } catch (e) {
          throw dbError(e, "Oracle");
        } finally {
          await conn?.close().catch(() => undefined);
        }
      },
    ),
    execute: action<WriteInput>(
      {
        name: "Write (needs approval)",
        description: "Run ONE INSERT/UPDATE/DELETE with ? parameters in a transaction. UPDATE and DELETE need a WHERE clause. High risk: an admin approves each run.",
        risk: "high",
        inputSchema: writeInputSchema as unknown as Record<string, unknown>,
      },
      async (ctx, i) => {
        const guard = guardWriteSql(i.sql, "oracle");
        const { timeoutMs } = clampQuery(i);
        let conn: oracledb.Connection | undefined;
        try {
          conn = await open(ctx, timeoutMs);
          const r = await conn.execute(bindPositional(guard.sql, i.params), (i.params ?? []) as oracledb.BindParameters, { autoCommit: false });
          await conn.commit();
          return { verb: guard.verb, rowCount: r.rowsAffected ?? 0 };
        } catch (e) {
          await conn?.rollback().catch(() => undefined);
          throw dbError(e, "Oracle");
        } finally {
          await conn?.close().catch(() => undefined);
        }
      },
    ),
  },
});
