import mysql from "mysql2/promise";
import { action, defineConnector } from "../framework/define.js";
import { ALLOWED_HOSTS_FIELD, clampQuery, dbError, parseDbCredential, queryInputSchema, resolveDbHost, tlsOptions, writeInputSchema, type QueryInput, type WriteInput } from "./lib/db.js";
import { guardReadOnlySql, guardWriteSql } from "./lib/sql-guard.js";

export default defineConnector({
  key: "mysql",
  name: "MySQL",
  category: "database",
  icon: "mysql",
  description: "Query MySQL/MariaDB read-only by default (READ ONLY transaction, 30 s timeout, 1000-row cap); writes are a separate approval-gated action.",
  auth: {
    type: "custom",
    fields: [
      { key: "connectionString", label: "Connection string mysql://… (or use the fields below)", secret: true, optional: true },
      { key: "host", label: "Host", secret: false, optional: true },
      { key: "port", label: "Port (3306)", secret: false, optional: true },
      { key: "database", label: "Database", secret: false, optional: true },
      { key: "user", label: "User (use a read-only account)", secret: false, optional: true },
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
        const guard = guardReadOnlySql(i.sql, "mysql");
        const { maxRows, timeoutMs } = clampQuery(i);
        const target = parseDbCredential(ctx, 3306, ["mysql:", "mariadb:"]);
        const ip = await resolveDbHost(ctx, target.host);
        const tls = tlsOptions(target.ssl, target.host);
        let conn: mysql.Connection | undefined;
        try {
          conn = await mysql.createConnection({
            host: ip,
            port: target.port,
            user: target.user,
            password: target.password,
            database: target.database,
            ssl: tls === false ? undefined : tls,
            connectTimeout: 10_000,
            multipleStatements: false,
            supportBigNumbers: true,
            bigNumberStrings: true,
            dateStrings: true,
          });
          await conn.query(`SET SESSION MAX_EXECUTION_TIME = ${Math.floor(timeoutMs)}`);
          await conn.query("START TRANSACTION READ ONLY");
          const sql = guard.wrappable ? `SELECT * FROM (${guard.sql}\n) AS kz_sub LIMIT ${maxRows + 1}` : guard.sql;
          const [rowsRaw, fields] = await conn.query({ sql, timeout: timeoutMs + 2_000, values: i.params ?? [] });
          await conn.query("ROLLBACK").catch(() => undefined);
          const rows = Array.isArray(rowsRaw) ? (rowsRaw as Array<Record<string, unknown>>) : [];
          return {
            columns: (Array.isArray(fields) ? fields : []).map((f) => ({ name: (f as { name: string }).name, type: (f as { columnType?: number }).columnType })),
            rows: rows.slice(0, maxRows),
            rowCount: Math.min(rows.length, maxRows),
            truncated: rows.length > maxRows,
          };
        } catch (e) {
          throw dbError(e, "MySQL");
        } finally {
          await conn?.end().catch(() => undefined);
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
        const guard = guardWriteSql(i.sql, "mysql");
        const { timeoutMs } = clampQuery(i);
        const target = parseDbCredential(ctx, 3306, ["mysql:", "mariadb:"]);
        const ip = await resolveDbHost(ctx, target.host);
        const tls = tlsOptions(target.ssl, target.host);
        let conn: mysql.Connection | undefined;
        try {
          conn = await mysql.createConnection({
            host: ip, port: target.port, user: target.user, password: target.password, database: target.database,
            ssl: tls === false ? undefined : tls, connectTimeout: 10_000, multipleStatements: false,
          });
          await conn.query("START TRANSACTION");
          const [res] = await conn.query({ sql: guard.sql, timeout: timeoutMs, values: i.params ?? [] });
          await conn.query("COMMIT");
          const r = res as { affectedRows?: number; insertId?: number };
          return { verb: guard.verb, rowCount: r.affectedRows ?? 0, insertId: r.insertId || undefined };
        } catch (e) {
          await conn?.query("ROLLBACK").catch(() => undefined);
          throw dbError(e, "MySQL");
        } finally {
          await conn?.end().catch(() => undefined);
        }
      },
    ),
  },
});
