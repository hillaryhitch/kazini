import { generateKeyPairSync, createVerify } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { guardReadOnlySql, guardWriteSql } from "../src/connectors/lib/sql-guard.js";
import { capture, setup } from "./helpers.js";

const tds: { cfg?: any; sql?: string; params: Array<[string, unknown]>; cancelled: boolean; closed: boolean; rows: number } = { params: [], cancelled: false, closed: false, rows: 5 };
vi.mock("tedious", () => {
  class Request {
    sqlTextOrProcedure = "";
    handlers: Record<string, (a: any) => void> = {};
    constructor(_sql: string, public cb: (err?: Error | null, n?: number) => void) {}
    addParameter(n: string, _t: unknown, v: unknown) { tds.params.push([n, v]); }
    on(ev: string, h: (a: any) => void) { this.handlers[ev] = h; }
  }
  class Connection {
    handlers: Record<string, (e?: Error) => void> = {};
    constructor(cfg: any) { tds.cfg = cfg; }
    once(ev: string, h: (e?: Error) => void) { this.handlers[ev] = h; }
    connect() { queueMicrotask(() => this.handlers.connect?.()); }
    execSql(req: Request) {
      tds.sql = req.sqlTextOrProcedure;
      queueMicrotask(() => {
        req.handlers.columnMetadata?.([{ colName: "id" }]);
        for (let i = 0; i < tds.rows && !tds.cancelled; i++) req.handlers.row?.([{ metadata: { colName: "id" }, value: i + 1 }]);
        req.cb(null, 1);
      });
    }
    cancel() { tds.cancelled = true; }
    close() { tds.closed = true; }
  }
  return { Connection, Request, TYPES: { Int: "int", Float: "float", Bit: "bit", NVarChar: "nvarchar" } };
});

const ora: { cs?: string; sql: string[]; opts: any[]; committed: number; rolledBack: number } = { sql: [], opts: [], committed: 0, rolledBack: 0 };
vi.mock("oracledb", () => ({
  default: {
    OUT_FORMAT_ARRAY: 4001,
    async getConnection(a: any) {
      ora.cs = a.connectString;
      return {
        callTimeout: 0,
        async execute(sql: string, _b?: unknown, o?: any) {
          ora.sql.push(sql);
          ora.opts.push(o);
          if (/^SET TRANSACTION/.test(sql)) return {};
          if (/^(INSERT|UPDATE|DELETE)/i.test(sql)) return { rowsAffected: 2 };
          return { metaData: [{ name: "ID" }], rows: [[1], [2], [3]] };
        },
        async commit() { ora.committed++; },
        async rollback() { ora.rolledBack++; },
        async close() {},
      };
    },
  },
}));

beforeEach(() => {
  tds.params = []; tds.cancelled = false; tds.closed = false; tds.rows = 5; tds.sql = undefined;
  ora.sql = []; ora.opts = []; ora.committed = 0; ora.rolledBack = 0;
});

const pg = (extra: Record<string, string> = {}) => ({ type: "custom", data: { host: "db.example.com", user: "ro", password: "pw-secret-123", database: "app", ...extra } });

describe("dialect guards", () => {
  it.each([
    ["tsql", "SELECT TOP 5 [delete], name FROM dbo.t WHERE x = ?"],
    ["tsql", "WITH c AS (SELECT 1 a) SELECT a FROM c"],
    ["oracle", "SELECT * FROM t WHERE ROWNUM <= 5 AND name = 'x; drop'"],
    ["snowflake", "SELECT $$ delete $$, a FROM t // comment drop"],
    ["bigquery", "SELECT `p.d.t`.a FROM `p.d.t` # c"],
    ["databricks", "SELECT * FROM main.default.t WHERE a = ?"],
  ] as const)("allows %s: %s", (d, sql) => expect(() => guardReadOnlySql(sql, d)).not.toThrow());

  it.each([
    ["tsql", "EXEC xp_cmdshell 'dir'"],
    ["tsql", "SELECT * FROM OPENROWSET('SQLNCLI','x','select 1')"],
    ["tsql", "SELECT 1; WAITFOR DELAY '0:0:30'"],
    ["tsql", "SELECT * INTO t2 FROM t"],
    ["oracle", "SELECT * FROM t FOR UPDATE"],
    ["oracle", "SELECT utl_http.request('http://x') FROM dual"],
    ["oracle", "SELECT q'[x]' FROM dual"],
    ["oracle", "BEGIN null; END;"],
    ["snowflake", "COPY INTO @s FROM t"],
    ["snowflake", "SELECT system$wait(60)"],
    ["bigquery", "SELECT '''a''' ; DROP TABLE x"],
    ["bigquery", "EXPORT DATA OPTIONS(uri='gs://x') AS SELECT 1"],
    ["databricks", "SELECT reflect('java.lang.Runtime','getRuntime')"],
    ["databricks", "OPTIMIZE t"],
  ] as const)("rejects %s: %s", (d, sql) => expect(() => guardReadOnlySql(sql, d)).toThrow());

  it("write guard: one INSERT/UPDATE/DELETE, WHERE required, no DDL", () => {
    expect(guardWriteSql("INSERT INTO t(a) VALUES (?)", "postgres").verb).toBe("insert");
    expect(guardWriteSql("UPDATE t SET a = 1 WHERE id = ?;", "mysql").verb).toBe("update");
    expect(guardWriteSql("DELETE FROM t WHERE id = ?", "tsql").verb).toBe("delete");
    for (const bad of ["UPDATE t SET a = 1", "DELETE FROM t", "DROP TABLE t", "TRUNCATE t", "INSERT INTO t VALUES (1); DELETE FROM t WHERE 1=1", "SELECT 1", "INSERT INTO t SELECT * FROM u; GRANT ALL ON t TO x", "UPDATE t SET a = pg_sleep(9) WHERE 1=1"]) {
      expect(() => guardWriteSql(bad, "postgres"), bad).toThrow();
    }
  });
});

describe("hard caps and credential binding", () => {
  it("rejects maxRows over 1000 at the schema and enforces 30 s", async () => {
    const { exec } = await setup();
    const r = await exec({ connector: "mssql", action: "query", input: { sql: "SELECT 1", maxRows: 5000 }, credential: pg() });
    expect(r.ok).toBe(false);
    const r2 = await exec({ connector: "mssql", action: "query", input: { sql: "SELECT 1", timeoutMs: 60000 }, credential: pg() });
    expect(r2.ok).toBe(false);
  });

  it("refuses a host outside allowedHosts without connecting", async () => {
    const { exec } = await setup();
    const r = await exec({ connector: "mssql", action: "query", input: { sql: "SELECT 1" }, credential: pg({ allowedHosts: "other.example.com" }) });
    expect(r).toMatchObject({ ok: false, code: "blocked" });
    expect(tds.cfg).toBeUndefined();
  });
});

describe("mssql", () => {
  it("pins the resolved IP, uses read intent, binds ? as @pN, stops at the row cap", async () => {
    const { exec } = await setup();
    const r = await exec({ connector: "mssql", action: "query", input: { sql: "SELECT id FROM t WHERE a = ? AND b = ?", params: ["x", 3], maxRows: 2 }, credential: pg({ ssl: "require" }) });
    expect(r).toMatchObject({ ok: true, output: { rows: [{ id: 1 }, { id: 2 }], rowCount: 2, truncated: true, columns: [{ name: "id" }] }, risk: "low" });
    expect(tds.cfg).toMatchObject({ server: "93.184.216.34", options: { port: 1433, readOnlyIntent: true, serverName: "db.example.com", encrypt: true, trustServerCertificate: true, requestTimeout: 30000 } });
    expect(tds.sql).toBe("SELECT id FROM t WHERE a = @p1 AND b = @p2");
    expect(tds.params).toEqual([["p1", "x"], ["p2", 3]]);
    expect(tds.cancelled).toBe(true);
    expect(tds.closed).toBe(true);
  });

  it("blocks private hosts, refuses writes in query, and execute is high risk inside a transaction", async () => {
    const { exec } = await setup();
    expect(await exec({ connector: "mssql", action: "query", input: { sql: "SELECT 1" }, credential: pg({ host: "internal.corp" }) })).toMatchObject({ ok: false, code: "blocked" });
    expect(await exec({ connector: "mssql", action: "query", input: { sql: "DELETE FROM t" }, credential: pg() })).toMatchObject({ ok: false, code: "invalid_input" });
    const w = await exec({ connector: "mssql", action: "execute", input: { sql: "UPDATE t SET a = ? WHERE id = ?", params: [1, 2] }, credential: pg() });
    expect(w).toMatchObject({ ok: true, risk: "high", output: { verb: "update", rowCount: 1 } });
    expect(tds.sql).toBe("SET XACT_ABORT ON; BEGIN TRAN; UPDATE t SET a = @p1 WHERE id = @p2; COMMIT TRAN;");
    expect(await exec({ connector: "mssql", action: "execute", input: { sql: "UPDATE t SET a = 1" }, credential: pg() })).toMatchObject({ ok: false, code: "invalid_input" });
  });
});

describe("oracle", () => {
  it("runs in a READ ONLY transaction with a row cap and pinned IP", async () => {
    const { exec } = await setup();
    const r = await exec({ connector: "oracle", action: "query", input: { sql: "SELECT id FROM t WHERE a = ?", params: [7], maxRows: 2 }, credential: pg({ database: "ORCLPDB1", ssl: "disable" }) });
    expect(r).toMatchObject({ ok: true, output: { rows: [{ ID: 1 }, { ID: 2 }], rowCount: 2, truncated: true } });
    expect(ora.cs).toContain("HOST=93.184.216.34");
    expect(ora.cs).toContain("PROTOCOL=tcp)");
    expect(ora.sql).toEqual(["SET TRANSACTION READ ONLY", "SELECT id FROM t WHERE a = :1"]);
    expect(ora.opts[1]).toMatchObject({ maxRows: 3 });
    expect(ora.rolledBack).toBe(1);
  });

  it("writes commit only through execute", async () => {
    const { exec } = await setup();
    const w = await exec({ connector: "oracle", action: "execute", input: { sql: "DELETE FROM t WHERE id = ?", params: [1] }, credential: pg({ database: "SVC" }) });
    expect(w).toMatchObject({ ok: true, risk: "high", output: { verb: "delete", rowCount: 2 } });
    expect(ora.committed).toBe(1);
  });
});

describe("snowflake", () => {
  const cred = (extra: Record<string, string> = {}) => ({ type: "custom", data: { account: "xy12345.eu-west-1", token: "pat-secret-token-abc", role: "RO", warehouse: "WH", database: "D", ...extra } });

  it("uses the SQL API with a PAT, binds params, caps rows, and sets a timeout", async () => {
    const { exec, mock } = await setup();
    const seen = capture(mock.get("https://xy12345.eu-west-1.snowflakecomputing.com"), { path: "/api/v2/statements", method: "POST" }, 200, {
      code: "090001", statementHandle: "h1", resultSetMetaData: { numRows: 3, rowType: [{ name: "ID", type: "fixed" }] }, data: [["1"], ["2"], ["3"]],
    });
    const r = await exec({ connector: "snowflake", action: "query", input: { sql: "SELECT id FROM t WHERE a = ?", params: ["x", 4], maxRows: 2 }, credential: cred() });
    expect(r).toMatchObject({ ok: true, output: { rows: [{ ID: "1" }, { ID: "2" }], rowCount: 2, truncated: true } });
    expect(seen[0]!.headers.authorization).toBe("Bearer pat-secret-token-abc");
    expect(seen[0]!.headers["x-snowflake-authorization-token-type"]).toBe("PROGRAMMATIC_ACCESS_TOKEN");
    expect(seen[0]!.json()).toMatchObject({ statement: "SELECT id FROM t WHERE a = ?", timeout: 30, role: "RO", warehouse: "WH", bindings: { "1": { type: "TEXT", value: "x" }, "2": { type: "FIXED", value: "4" } } });
  });

  it("signs a key-pair JWT whose signature verifies, and never sends the key", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const { exec, mock } = await setup();
    const seen = capture(mock.get("https://xy12345.snowflakecomputing.com"), { path: "/api/v2/statements", method: "POST" }, 200, { resultSetMetaData: { rowType: [{ name: "A" }] }, data: [["1"]] });
    const r = await exec({ connector: "snowflake", action: "query", input: { sql: "SELECT 1 a" }, credential: { type: "custom", data: { account: "xy12345", user: "svc", privateKey: pem } } });
    expect(r.ok).toBe(true);
    const jwt = seen[0]!.headers.authorization!.replace("Bearer ", "");
    const [h, c, sig] = jwt.split(".") as [string, string, string];
    expect(seen[0]!.headers["x-snowflake-authorization-token-type"]).toBe("KEYPAIR_JWT");
    expect(JSON.parse(Buffer.from(c, "base64url").toString()).iss).toMatch(/^XY12345\.SVC\.SHA256:/);
    expect(createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(sig, "base64url"))).toBe(true);
    expect(seen[0]!.body).not.toContain("PRIVATE KEY");
  });

  it("polls a 202, then returns; execute reports affected rows; blocks hosts outside allowedHosts", async () => {
    const { exec, mock } = await setup();
    const pool = mock.get("https://acc1.snowflakecomputing.com");
    capture(pool, { path: "/api/v2/statements", method: "POST" }, 202, { statementHandle: "h-2" });
    capture(pool, { path: "/api/v2/statements/h-2" }, 200, { stats: { numRowsUpdated: 3 } });
    const w = await exec({ connector: "snowflake", action: "execute", input: { sql: "UPDATE t SET a = 1 WHERE id = 2" }, credential: cred({ account: "acc1" }) });
    expect(w).toMatchObject({ ok: true, risk: "high", output: { verb: "update", rowCount: 3 } });
    expect(await exec({ connector: "snowflake", action: "query", input: { sql: "SELECT 1" }, credential: cred({ account: "acc1", allowedHosts: "other.snowflakecomputing.com" }) })).toMatchObject({ ok: false, code: "blocked" });
    expect(await exec({ connector: "snowflake", action: "query", input: { sql: "SELECT 1" }, credential: cred({ account: "evil.com/x#" }) })).toMatchObject({ ok: false });
  });
});

describe("bigquery", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const sa = JSON.stringify({ client_email: "svc@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "my-proj-123", token_uri: "https://evil.example/token" });

  it("exchanges the service-account JWT with a read-only scope at the fixed Google endpoint", async () => {
    const { exec, mock } = await setup();
    const tok = capture(mock.get("https://oauth2.googleapis.com"), { path: "/token", method: "POST" }, 200, { access_token: "ya29.bq" });
    const q = capture(mock.get("https://bigquery.googleapis.com"), { path: "/bigquery/v2/projects/my-proj-123/queries", method: "POST" }, 200, {
      jobComplete: true, schema: { fields: [{ name: "n", type: "INTEGER" }] }, rows: [{ f: [{ v: "1" }] }, { f: [{ v: "2" }] }, { f: [{ v: "3" }] }],
    });
    const r = await exec({ connector: "bigquery", action: "query", input: { sql: "SELECT n FROM `p.d.t` WHERE a = ?", params: ["x"], maxRows: 2 }, credential: { type: "custom", data: { serviceAccountJson: sa } } });
    expect(r).toMatchObject({ ok: true, output: { rows: [{ n: "1" }, { n: "2" }], rowCount: 2, truncated: true } });
    const claims = JSON.parse(Buffer.from(new URLSearchParams(tok[0]!.body).get("assertion")!.split(".")[1]!, "base64url").toString());
    expect(claims).toMatchObject({ iss: "svc@p.iam.gserviceaccount.com", scope: "https://www.googleapis.com/auth/bigquery.readonly", aud: "https://oauth2.googleapis.com/token" });
    expect(q[0]!.headers.authorization).toBe("Bearer ya29.bq");
    expect(q[0]!.json()).toMatchObject({ useLegacySql: false, maxResults: 3, maximumBytesBilled: "1000000000", jobTimeoutMs: "30000", parameterMode: "POSITIONAL" });
  });

  it("writes request the full scope and report DML rows", async () => {
    const { exec, mock } = await setup();
    const tok = capture(mock.get("https://oauth2.googleapis.com"), { path: "/token", method: "POST" }, 200, { access_token: "ya29.bq2" });
    capture(mock.get("https://bigquery.googleapis.com"), { path: "/bigquery/v2/projects/my-proj-123/queries", method: "POST" }, 200, { jobComplete: true, numDmlAffectedRows: "4" });
    const w = await exec({ connector: "bigquery", action: "execute", input: { sql: "DELETE FROM `p.d.t` WHERE a = 1" }, credential: { type: "custom", data: { serviceAccountJson: sa } } });
    expect(w).toMatchObject({ ok: true, risk: "high", output: { verb: "delete", rowCount: 4 } });
    expect(JSON.parse(Buffer.from(new URLSearchParams(tok[0]!.body).get("assertion")!.split(".")[1]!, "base64url").toString()).scope).toBe("https://www.googleapis.com/auth/bigquery");
  });
});

describe("databricks", () => {
  const cred = (extra: Record<string, string> = {}) => ({ type: "custom", data: { host: "adb-1.2.azuredatabricks.net", token: "dapi-secret-token-9", warehouseId: "wh1", catalog: "main", ...extra } });

  it("posts to the statement API with row_limit and returns rows", async () => {
    const { exec, mock } = await setup();
    const seen = capture(mock.get("https://adb-1.2.azuredatabricks.net"), { path: "/api/2.0/sql/statements", method: "POST" }, 200, {
      statement_id: "s1", status: { state: "SUCCEEDED" }, manifest: { schema: { columns: [{ name: "n", type_name: "INT" }] }, truncated: false }, result: { data_array: [["1"], ["2"], ["3"]] },
    });
    const r = await exec({ connector: "databricks", action: "query", input: { sql: "SELECT n FROM t WHERE a = ?", params: [1], maxRows: 2 }, credential: cred() });
    expect(r).toMatchObject({ ok: true, output: { rows: [{ n: "1" }, { n: "2" }], rowCount: 2, truncated: true } });
    expect(seen[0]!.headers.authorization).toBe("Bearer dapi-secret-token-9");
    expect(seen[0]!.json()).toMatchObject({ warehouse_id: "wh1", row_limit: 3, on_wait_timeout: "CANCEL", catalog: "main", parameters: [{ value: "1", type: "BIGINT" }] });
  });

  it("maps FAILED and CANCELED states, polls pending, and enforces the host binding", async () => {
    const { exec, mock } = await setup();
    const pool = mock.get("https://adb-1.2.azuredatabricks.net");
    capture(pool, { path: "/api/2.0/sql/statements", method: "POST" }, 200, { statement_id: "s2", status: { state: "PENDING" } });
    capture(pool, { path: "/api/2.0/sql/statements/s2" }, 200, { statement_id: "s2", status: { state: "FAILED", error: { message: "PARSE_SYNTAX_ERROR near x\nmore" } } });
    expect(await exec({ connector: "databricks", action: "query", input: { sql: "SELECT x" }, credential: cred() })).toMatchObject({ ok: false, code: "upstream_error", error: expect.stringContaining("PARSE_SYNTAX_ERROR") });
    capture(pool, { path: "/api/2.0/sql/statements", method: "POST" }, 200, { statement_id: "s3", status: { state: "CANCELED" } });
    expect(await exec({ connector: "databricks", action: "query", input: { sql: "SELECT 1" }, credential: cred() })).toMatchObject({ ok: false, code: "timeout" });
    expect(await exec({ connector: "databricks", action: "query", input: { sql: "SELECT 1" }, credential: cred({ allowedHosts: "adb-9.azuredatabricks.net" }) })).toMatchObject({ ok: false, code: "blocked" });
    capture(pool, { path: "/api/2.0/sql/statements", method: "POST" }, 200, { statement_id: "s4", status: { state: "SUCCEEDED" }, result: { data_array: [["5"]] } });
    expect(await exec({ connector: "databricks", action: "execute", input: { sql: "INSERT INTO t VALUES (1)" }, credential: cred() })).toMatchObject({ ok: true, risk: "high", output: { verb: "insert", rowCount: 5 } });
  });
});
