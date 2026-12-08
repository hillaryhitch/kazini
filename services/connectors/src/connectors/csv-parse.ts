import { parse } from "csv-parse/sync";

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/** Header names become object keys: never let one be a prototype key (GHSA csv-parse "columns" pollution). */
export const safeColumn = (h: string, idx: number) => (!h ? `col${idx + 1}` : UNSAFE_KEYS.has(h) ? `_${h}` : h);
import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";

function cellToCsv(v: unknown, delimiter: string): string {
  if (v === null || v === undefined) return "";
  let str = typeof v === "object" ? JSON.stringify(v) : String(v);
  // Neutralise spreadsheet formula injection.
  if (/^[=+\-@\t\r]/.test(str)) str = `'${str}`;
  return /["\n\r]/.test(str) || str.includes(delimiter) ? `"${str.replace(/"/g, '""')}"` : str;
}

export default defineConnector({
  key: "csv-parse",
  name: "CSV",
  category: "data",
  icon: "📄",
  description: "Parse CSV text into rows/objects, or build CSV from objects.",
  auth: { type: "none", fields: [] },
  actions: {
    parse: action<{ csv: string; delimiter?: string; header?: boolean; maxRows?: number; trim?: boolean }>(
      {
        name: "Parse CSV",
        description: "Parse CSV text (header row -> objects by default).",
        risk: "low",
        inputSchema: s.obj(
          {
            csv: s.str("CSV text", { maxLength: 10_000_000 }),
            delimiter: s.str("Delimiter", { minLength: 1, maxLength: 1, default: "," }),
            header: s.bool("First row is a header", { default: true }),
            maxRows: s.int("Max rows", { minimum: 1, maximum: 100000, default: 10000 }),
            trim: s.bool("Trim cells", { default: true }),
          },
          ["csv"],
        ),
      },
      async (_ctx, i) => {
        const maxRows = i.maxRows ?? 10000;
        try {
          const rows = parse(i.csv, {
            columns: i.header ?? true ? (hdr: string[]) => hdr.map((h, idx) => safeColumn(h.trim(), idx)) : false,
            delimiter: i.delimiter ?? ",",
            bom: true,
            skip_empty_lines: true,
            relax_column_count: true,
            trim: i.trim ?? true,
            to: maxRows + 1,
          }) as unknown[];
          return { rows: rows.slice(0, maxRows), rowCount: Math.min(rows.length, maxRows), truncated: rows.length > maxRows, columns: i.header ?? true ? Object.keys((rows[0] as object) ?? {}) : undefined };
        } catch (e) {
          throw new ConnectorError("invalid_input", `Invalid CSV: ${((e as Error).message ?? "").slice(0, 200)}`);
        }
      },
    ),
    to_csv: action<{ rows: Array<Record<string, unknown>>; columns?: string[]; delimiter?: string }>(
      {
        name: "Build CSV",
        description: "Convert an array of objects to CSV text (formula injection neutralised).",
        risk: "low",
        inputSchema: s.obj(
          { rows: s.arr({ type: "object" }, "Rows", { maxItems: 100000 }), columns: s.arr(s.str(), "Column order"), delimiter: s.str("Delimiter", { minLength: 1, maxLength: 1, default: "," }) },
          ["rows"],
        ),
      },
      async (_ctx, i) => {
        const d = i.delimiter ?? ",";
        const cols = i.columns ?? [...new Set(i.rows.flatMap((r) => Object.keys(r)))];
        const lines = [cols.map((c) => cellToCsv(c, d)).join(d), ...i.rows.map((r) => cols.map((c) => cellToCsv(r[c], d)).join(d))];
        return { csv: lines.join("\r\n"), rowCount: i.rows.length, columns: cols };
      },
    ),
  },
});
