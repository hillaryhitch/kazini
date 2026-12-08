import { describe, expect, it, vi } from "vitest";
import { guardReadOnlySql } from "../src/connectors/lib/sql-guard.js";
import { setup } from "./helpers.js";

const calls: Array<{ cfg?: any; q?: any }> = [];
vi.mock("pg", () => {
  class Client {
    constructor(cfg: any) {
      calls.push({ cfg });
    }
    async connect() {}
    async query(q: any) {
      calls.push({ q });
      if (typeof q === "object") return { rows: [{ id: 1 }, { id: 2 }, { id: 3 }], fields: [{ name: "id", dataTypeID: 23 }] };
      return { rows: [], fields: [] };
    }
    async end() {}
  }
  return { default: { Client } };
});

describe("read-only SQL guard", () => {
  it.each([
    "SELECT * FROM users WHERE id = $1",
    "with t as (select 1 as a) select a from t",
    "SELECT 'insert; drop table x' AS s",
    'SELECT "update" FROM t -- delete everything',
    "SELECT $$ DELETE $$",
    "VALUES (1),(2)",
    "EXPLAIN SELECT 1",
    "select replace(name, 'a', 'b'), created_at desc from t order by 2 desc fetch first 5 rows only;",
  ])("allows: %s", (sql) => {
    expect(() => guardReadOnlySql(sql, "postgres")).not.toThrow();
  });

  it.each([
    "DELETE FROM users",
    "SELECT 1; DROP TABLE users",
    "WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d",
    "SELECT * INTO newtable FROM users",
    "SELECT * FROM users FOR UPDATE",
    "SELECT pg_sleep(100)",
    "SELECT pg_read_file('/etc/passwd')",
    "SELECT set_config('transaction_read_only','off',true)",
    "EXPLAIN ANALYZE DELETE FROM t",
    "COPY users TO PROGRAM 'curl x'",
    "SELECT 1) AS x UNION (SELECT 2",
    "SELECT 'unterminated",
    "/* unterminated",
    "SELECT dblink('host=x','select 1')",
  ])("rejects: %s", (sql) => {
    expect(() => guardReadOnlySql(sql, "postgres")).toThrow();
  });

  it("mysql specifics", () => {
    expect(() => guardReadOnlySql("SELECT * FROM t INTO OUTFILE '/tmp/x'", "mysql")).toThrow();
    expect(() => guardReadOnlySql("SELECT /*!50000 SLEEP(5) */ 1", "mysql")).toThrow();
    expect(() => guardReadOnlySql("SELECT SLEEP(10)", "mysql")).toThrow();
    expect(() => guardReadOnlySql("SELECT `delete` FROM t # comment", "mysql")).not.toThrow();
    expect(guardReadOnlySql("SHOW TABLES", "mysql").wrappable).toBe(false);
  });
});

describe("postgres connector", () => {
  it("runs in a READ ONLY transaction with timeout, wraps for row limit, pins the resolved IP", async () => {
    const { exec } = await setup();
    calls.length = 0;
    const r = await exec({ connector: "postgres", action: "query", input: { sql: "SELECT id FROM t WHERE x = $1;", params: ["a"], maxRows: 2, timeoutMs: 5000 }, credential: { type: "custom", data: { connectionString: "postgres://ro:pw-secret@db.example.com:6543/app" } } });
    expect(r).toMatchObject({ ok: true, output: { rows: [{ id: 1 }, { id: 2 }], rowCount: 2, truncated: true, columns: [{ name: "id" }] } });
    expect(calls[0]!.cfg).toMatchObject({ host: "93.184.216.34", port: 6543, database: "app", user: "ro", statement_timeout: 5000, ssl: { rejectUnauthorized: true, servername: "db.example.com" } });
    const qs = calls.slice(1).map((c) => (typeof c.q === "string" ? c.q : c.q.text));
    expect(qs[0]).toBe("BEGIN TRANSACTION READ ONLY");
    expect(qs[1]).toBe("SET LOCAL statement_timeout = 5000");
    expect(qs[3]).toBe("SELECT * FROM (SELECT id FROM t WHERE x = $1\n) AS kz_sub LIMIT 3");
    expect(qs[4]).toBe("ROLLBACK");
  });

  it("refuses writes before connecting and private hosts without allow-list", async () => {
    const { exec } = await setup();
    calls.length = 0;
    expect(await exec({ connector: "postgres", action: "query", input: { sql: "DROP TABLE x" }, credential: { type: "custom", data: { host: "db.example.com" } } })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(calls).toHaveLength(0);
    expect(await exec({ connector: "postgres", action: "query", input: { sql: "SELECT 1" }, credential: { type: "custom", data: { host: "internal.corp" } } })).toMatchObject({ ok: false, code: "blocked" });
    const allowed = await setup({ CONNECTOR_ALLOW_PRIVATE_HOSTS: "internal.corp" });
    expect((await allowed.exec({ connector: "postgres", action: "query", input: { sql: "SELECT 1" }, credential: { type: "custom", data: { host: "internal.corp", ssl: "disable" } } })).ok).toBe(true);
  });

  it("execute is high risk, runs in a committing transaction, and refuses unscoped writes", async () => {
    const { exec } = await setup();
    calls.length = 0;
    const cred = { type: "custom", data: { host: "db.example.com", user: "rw" } };
    const r = await exec({ connector: "postgres", action: "execute", input: { sql: "UPDATE t SET a = $1 WHERE id = $2", params: [1, 2] }, credential: cred });
    expect(r).toMatchObject({ ok: true, risk: "high", output: { verb: "update" } });
    const qs = calls.slice(1).map((c) => (typeof c.q === "string" ? c.q : c.q.text));
    expect(qs[0]).toBe("BEGIN");
    expect(qs[2]).toBe("UPDATE t SET a = $1 WHERE id = $2");
    expect(qs[3]).toBe("COMMIT");
    calls.length = 0;
    expect(await exec({ connector: "postgres", action: "execute", input: { sql: "DELETE FROM t" }, credential: cred })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(calls).toHaveLength(0);
  });
});
