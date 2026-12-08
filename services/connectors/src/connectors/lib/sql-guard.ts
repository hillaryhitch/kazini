/**
 * Read-only SQL guard (defence in depth — the connectors ALSO run every query inside a READ ONLY
 * transaction with a statement timeout, and operators should use a read-only DB role).
 *
 * Accepts a single SELECT / WITH / VALUES / TABLE / SHOW / EXPLAIN (without ANALYZE) statement.
 * Rejects multiple statements, data-modifying keywords anywhere outside literals/identifiers,
 * SELECT … INTO, row locks, and dangerous functions (file access, sleep, dblink, config changes).
 */
import { ConnectorError } from "../../framework/errors.js";

export type SqlDialect = "postgres" | "mysql" | "tsql" | "oracle" | "snowflake" | "bigquery" | "databricks";

/** Backslash escapes inside quoted strings. */
const BACKSLASH_ESCAPES = new Set<SqlDialect>(["mysql", "bigquery", "databricks", "snowflake"]);
const BACKTICK_IDENT = new Set<SqlDialect>(["mysql", "bigquery", "databricks"]);
const HASH_COMMENT = new Set<SqlDialect>(["mysql", "bigquery"]);
const DOLLAR_QUOTE = new Set<SqlDialect>(["postgres", "snowflake"]);

const EXTRA_FORBIDDEN_WORDS: Partial<Record<SqlDialect, string[]>> = {
  tsql: ["exec", "openrowset", "opendatasource", "bulk", "waitfor", "backup", "restore", "dbcc", "reconfigure", "readtext", "writetext", "updatetext"],
  oracle: ["declare", "flashback", "noaudit"],
  bigquery: ["export"],
};
const EXTRA_FORBIDDEN_FUNCTIONS: Partial<Record<SqlDialect, string[]>> = {
  tsql: ["xp_cmdshell", "sp_executesql", "sp_oacreate", "sp_configure", "openquery"],
  oracle: ["dbms_lock.sleep", "dbms_pipe", "utl_http", "utl_file", "utl_tcp", "utl_smtp", "dbms_scheduler", "dbms_job", "dbms_xmlquery"],
  snowflake: ["system$wait", "system$abort_session", "system$cancel_query"],
  bigquery: ["external_query"],
  databricks: ["reflect", "java_method", "try_reflect"],
};

// Only keywords that can smuggle a write/lock into a statement that starts with SELECT/WITH/etc.
// (statement-level commands are already excluded by the first-keyword whitelist).
const FORBIDDEN_KEYWORDS = [
  "insert", "update", "delete", "merge", "upsert", "drop", "alter", "create", "truncate", "grant", "revoke",
  "copy", "call", "execute", "prepare", "deallocate", "lock", "unlock", "vacuum", "into", "outfile", "dumpfile",
  "handler", "notify", "listen", "refresh", "attach", "detach", "shutdown", "kill", "flush",
];

const FORBIDDEN_FUNCTIONS = [
  "pg_sleep", "pg_sleep_for", "pg_sleep_until", "pg_read_file", "pg_read_binary_file", "pg_ls_dir", "pg_stat_file",
  "lo_import", "lo_export", "lo_get", "lo_put", "lo_create", "lo_unlink", "dblink", "dblink_exec", "dblink_connect",
  "pg_terminate_backend", "pg_cancel_backend", "pg_reload_conf", "pg_rotate_logfile", "set_config", "pg_advisory_lock",
  "pg_advisory_xact_lock", "pg_try_advisory_lock", "nextval", "setval", "query_to_xml", "pg_logical_emit_message",
  "txid_current", "pg_switch_wal", "pg_create_restore_point",
  "sleep", "benchmark", "load_file", "get_lock", "release_lock", "sys_exec", "sys_eval",
];

const ALLOWED_FIRST = new Set(["select", "with", "values", "table", "show", "explain", "describe", "desc"]);

/** Strip comments and the contents of string literals / quoted identifiers, keeping structure. */
export function maskSql(sql: string, dialect: SqlDialect): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if ((c === "-" && next === "-") || (dialect === "snowflake" && c === "/" && next === "/")) {
      while (i < n && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (HASH_COMMENT.has(dialect) && c === "#") {
      while (i < n && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (c === "/" && next === "*") {
      if (dialect === "mysql" && sql[i + 2] === "!") {
        throw new ConnectorError("invalid_input", "MySQL executable comments are not allowed");
      }
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") { depth++; i += 2; continue; }
        if (sql[i] === "*" && sql[i + 1] === "/") { depth--; i += 2; continue; }
        i++;
      }
      if (depth > 0) throw new ConnectorError("invalid_input", "Unterminated comment in SQL");
      out += " ";
      continue;
    }
    if (DOLLAR_QUOTE.has(dialect) && c === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end < 0) throw new ConnectorError("invalid_input", "Unterminated dollar-quoted string in SQL");
        out += "''";
        i = end + tag.length;
        continue;
      }
    }
    if (dialect === "tsql" && c === "[") {
      i++;
      while (i < n && !(sql[i] === "]" && sql[i + 1] !== "]")) i += sql[i] === "]" ? 2 : 1;
      if (i >= n) throw new ConnectorError("invalid_input", "Unterminated bracketed identifier in SQL");
      i++;
      out += "[x]";
      continue;
    }
    if ((dialect === "bigquery" || dialect === "databricks") && (sql.startsWith("'''", i) || sql.startsWith('"""', i))) {
      throw new ConnectorError("invalid_input", "Triple-quoted strings are not allowed");
    }
    if (dialect === "oracle" && /^[qQ]'/.test(sql.slice(i, i + 2)) && !/[A-Za-z0-9_$#]/.test(sql[i - 1] ?? " ")) {
      throw new ConnectorError("invalid_input", "Alternative quoting (q'...') is not allowed");
    }
    if (c === "'" || c === '"' || (BACKTICK_IDENT.has(dialect) && c === "`")) {
      const q = c;
      i++;
      while (i < n) {
        if (BACKSLASH_ESCAPES.has(dialect) && sql[i] === "\\" && q !== "`") { i += 2; continue; }
        if (sql[i] === q) {
          if (sql[i + 1] === q) { i += 2; continue; }
          break;
        }
        i++;
      }
      if (i >= n) throw new ConnectorError("invalid_input", "Unterminated quoted string in SQL");
      i++;
      out += q === "'" ? "''" : `${q}x${q}`;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

export interface GuardResult {
  /** The statement with trailing semicolon/whitespace removed. */
  sql: string;
  /** Whether it can be wrapped in a sub-select to enforce a row limit. */
  wrappable: boolean;
}

export function guardReadOnlySql(sqlRaw: string, dialect: SqlDialect): GuardResult {
  const sql = sqlRaw.trim().replace(/;\s*$/, "").trim();
  if (!sql) throw new ConnectorError("invalid_input", "SQL is empty");
  if (sql.length > 100_000) throw new ConnectorError("invalid_input", "SQL is too long");
  const masked = maskSql(sql, dialect);
  if (masked.includes(";")) throw new ConnectorError("invalid_input", "Only a single SQL statement is allowed");
  let depth = 0;
  for (const ch of masked) {
    if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) break;
  }
  if (depth !== 0) throw new ConnectorError("invalid_input", "Unbalanced parentheses in SQL");
  const lower = masked.toLowerCase();
  const words = lower.match(/[a-z_][a-z0-9_$]*/g) ?? [];
  const first = words[0];
  if (!first || !ALLOWED_FIRST.has(first)) {
    throw new ConnectorError("invalid_input", "Only read-only SELECT/WITH/VALUES/TABLE/SHOW/EXPLAIN statements are allowed");
  }
  if (first === "explain" && /\banaly[sz]e\b/.test(lower)) throw new ConnectorError("invalid_input", "EXPLAIN ANALYZE is not allowed");
  const forbidden = new Set([...FORBIDDEN_KEYWORDS, ...(EXTRA_FORBIDDEN_WORDS[dialect] ?? [])]);
  for (const w of words) {
    if (forbidden.has(w)) throw new ConnectorError("invalid_input", `Statement contains a forbidden keyword: ${w.toUpperCase()}`);
  }
  for (const f of [...FORBIDDEN_FUNCTIONS, ...(EXTRA_FORBIDDEN_FUNCTIONS[dialect] ?? [])]) {
    if (new RegExp(`\\b${f.replace(/[.$]/g, "\\$&")}\\s*[(.]`).test(lower)) throw new ConnectorError("invalid_input", `Function ${f}() is not allowed`);
  }
  return { sql, wrappable: first === "select" || first === "with" || first === "values" || first === "table" };
}

const WRITE_FIRST = new Set(["insert", "update", "delete"]);
const WRITE_FORBIDDEN = new Set([
  "drop", "alter", "create", "truncate", "grant", "revoke", "call", "execute", "exec", "prepare", "copy", "vacuum", "shutdown",
  "kill", "outfile", "dumpfile", "handler", "attach", "detach", "declare", "merge", "load", "bulk", "openrowset",
]);

/**
 * Guard for the approval-gated write action: exactly one INSERT / UPDATE / DELETE statement, no DDL,
 * no privilege changes, and UPDATE / DELETE must carry a WHERE clause (no accidental full-table writes).
 */
export function guardWriteSql(sqlRaw: string, dialect: SqlDialect): { sql: string; verb: "insert" | "update" | "delete" } {
  const sql = sqlRaw.trim().replace(/;\s*$/, "").trim();
  if (!sql) throw new ConnectorError("invalid_input", "SQL is empty");
  if (sql.length > 100_000) throw new ConnectorError("invalid_input", "SQL is too long");
  const masked = maskSql(sql, dialect);
  if (masked.includes(";")) throw new ConnectorError("invalid_input", "Only a single SQL statement is allowed");
  const lower = masked.toLowerCase();
  const words = lower.match(/[a-z_][a-z0-9_$]*/g) ?? [];
  const first = words[0];
  if (!first || !WRITE_FIRST.has(first)) throw new ConnectorError("invalid_input", "Only a single INSERT, UPDATE or DELETE statement is allowed");
  for (const w of words) if (WRITE_FORBIDDEN.has(w)) throw new ConnectorError("invalid_input", `Statement contains a forbidden keyword: ${w.toUpperCase()}`);
  for (const f of [...FORBIDDEN_FUNCTIONS, ...(EXTRA_FORBIDDEN_FUNCTIONS[dialect] ?? [])]) {
    if (new RegExp(`\\b${f.replace(/[.$]/g, "\\$&")}\\s*[(.]`).test(lower)) throw new ConnectorError("invalid_input", `Function ${f}() is not allowed`);
  }
  if ((first === "update" || first === "delete") && !/\bwhere\b/.test(lower)) {
    throw new ConnectorError("invalid_input", `${first.toUpperCase()} without a WHERE clause is not allowed`);
  }
  return { sql, verb: first as "insert" | "update" | "delete" };
}
