import pg from "pg";
import { action, defineConnector } from "../framework/define.js";
import { ALLOWED_HOSTS_FIELD, clampQuery, dbError, parseDbCredential, queryInputSchema, resolveDbHost, tlsOptions, writeInputSchema, type QueryInput, type WriteInput } from "./lib/db.js";
import { guardReadOnlySql, guardWriteSql } from "./lib/sql-guard.js";

export default defineConnector({
  key: "postgres",
  name: "PostgreSQL",
  category: "database",
  icon: "postgresql",
  description: "Query PostgreSQL read-only by default (READ ONLY transaction, 30 s timeout, 1000-row cap); writes are a separate approval-gated action.",
  auth: {
    type: "custom",
    fields: [
      { key: "connectionString", label: "Connection string postgres://… (or use the fields below)", secret: true, optional: true },
      { key: "host", label: "Host", secret: false, optional: true },
      { key: "port", label: "Port (5432)", secret: false, optional: true },
      { key: "database", label: "Database", secret: false, optional: true },
      { key: "user", label: "User (use a read-only role)", secret: false, optional: true },
      { key: "password", label: "Password", secret: true, optional: true },
      { key: "ssl", label: "TLS: verify-full (default) | require | disable", secret: false, optional: true },
      ALLOWED_HOSTS_FIELD,
    ],
  },
  actions: {
    query: action<QueryInput>(
      {
        name: "Read-only query",
        description: "Execute one SELECT-style statement with $1..$n parameters and return rows.",
        risk: "low",
        inputSchema: queryInputSchema as unknown as Record<string, unknown>,
      },
      async (ctx, i) => {
        const guard = guardReadOnlySql(i.sql, "postgres");
        const { maxRows, timeoutMs } = clampQuery(i);
        const target = parseDbCredential(ctx, 5432, ["postgres:", "postgresql:"]);
        const ip = await resolveDbHost(ctx, target.host);
        const client = new pg.Client({
          host: ip,
          port: target.port,
          database: target.database,
          user: target.user,
          password: target.password,
          ssl: tlsOptions(target.ssl, target.host),
          connectionTimeoutMillis: 10_000,
          query_timeout: timeoutMs + 2_000,
          statement_timeout: timeoutMs,
          application_name: "kazini-connectors",
        });
        const sql = guard.wrappable ? `SELECT * FROM (${guard.sql}\n) AS kz_sub LIMIT ${maxRows + 1}` : guard.sql;
        try {
          await client.connect();
          await client.query("BEGIN TRANSACTION READ ONLY");
          await client.query(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`);
          await client.query("SET LOCAL idle_in_transaction_session_timeout = 60000");
          const r = await client.query({ text: sql, values: i.params ?? [] });
          await client.query("ROLLBACK").catch(() => undefined);
          const rows = (r.rows as Array<Record<string, unknown>>) ?? [];
          return {
            columns: (r.fields ?? []).map((f) => ({ name: f.name, dataTypeId: f.dataTypeID })),
            rows: rows.slice(0, maxRows),
            rowCount: Math.min(rows.length, maxRows),
            truncated: rows.length > maxRows,
          };
        } catch (e) {
          throw dbError(e, "PostgreSQL");
        } finally {
          await client.end().catch(() => undefined);
        }
      },
    ),
    execute: action<WriteInput>(
      {
        name: "Write (needs approval)",
        description: "Run ONE INSERT/UPDATE/DELETE with $1..$n parameters in a transaction. UPDATE and DELETE need a WHERE clause. High risk: an admin approves each run.",
        risk: "high",
        inputSchema: writeInputSchema as unknown as Record<string, unknown>,
      },
      async (ctx, i) => {
        const guard = guardWriteSql(i.sql, "postgres");
        const { timeoutMs } = clampQuery(i);
        const target = parseDbCredential(ctx, 5432, ["postgres:", "postgresql:"]);
        const ip = await resolveDbHost(ctx, target.host);
        const client = new pg.Client({
          host: ip, port: target.port, database: target.database, user: target.user, password: target.password,
          ssl: tlsOptions(target.ssl, target.host), connectionTimeoutMillis: 10_000, query_timeout: timeoutMs + 2_000,
          statement_timeout: timeoutMs, application_name: "kazini-connectors",
        });
        try {
          await client.connect();
          await client.query("BEGIN");
          await client.query(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`);
          const r = await client.query({ text: guard.sql, values: i.params ?? [] });
          await client.query("COMMIT");
          return { verb: guard.verb, rowCount: r.rowCount ?? 0 };
        } catch (e) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw dbError(e, "PostgreSQL");
        } finally {
          await client.end().catch(() => undefined);
        }
      },
    ),
  },
});
