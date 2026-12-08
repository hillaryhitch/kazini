import { action, bearerToken, defineConnector, s } from "../framework/define.js";
import type { ActionContext } from "../framework/types.js";
import { seg } from "./lib/util.js";

const API = "https://sheets.googleapis.com/v4/spreadsheets";
const auth = (ctx: ActionContext) => ({ authorization: `Bearer ${bearerToken(ctx)}` });
const cell = { type: ["string", "number", "boolean", "null"] };
const rows = s.arr(s.arr(cell), "Rows of cell values", { minItems: 1, maxItems: 10000 });
const base = {
  spreadsheetId: s.str("Spreadsheet id (from the URL)", { minLength: 10 }),
  range: s.str("A1 range, e.g. Sheet1!A1:D10", { minLength: 1 }),
};

export default defineConnector({
  key: "google-sheets",
  name: "Google Sheets",
  category: "productivity",
  icon: "googlesheets",
  description: "Read, append and update spreadsheet ranges.",
  auth: { type: "oauth2", fields: [{ key: "accessToken", label: "Google OAuth access token (spreadsheets scope)", secret: true }] },
  actions: {
    read_range: action<{ spreadsheetId: string; range: string; valueRenderOption?: string; asObjects?: boolean }>(
      {
        name: "Read range",
        description: "Read values from a range. Optionally map rows to objects using the first row as headers.",
        risk: "low",
        inputSchema: s.obj(
          {
            ...base,
            valueRenderOption: s.str("Value rendering", { enum: ["FORMATTED_VALUE", "UNFORMATTED_VALUE", "FORMULA"], default: "FORMATTED_VALUE" }),
            asObjects: s.bool("Use first row as headers", { default: false }),
          },
          ["spreadsheetId", "range"],
        ),
      },
      async (ctx, i) => {
        const res = await ctx.http.request<{ range: string; majorDimension: string; values?: unknown[][] }>({
          url: `${API}/${seg(i.spreadsheetId, "spreadsheetId")}/values/${encodeURIComponent(i.range)}`,
          headers: auth(ctx),
          query: { valueRenderOption: i.valueRenderOption ?? "FORMATTED_VALUE" },
          serviceName: "Google Sheets API",
        });
        const values = res.data.values ?? [];
        if (!i.asObjects) return { range: res.data.range, values, rowCount: values.length };
        const [header = [], ...body] = values;
        const keys = header.map((h, idx) => (String(h ?? "").trim() || `col${idx + 1}`));
        return { range: res.data.range, rows: body.map((r) => Object.fromEntries(keys.map((k, idx) => [k, r[idx] ?? null]))), rowCount: body.length };
      },
    ),
    append_rows: action<{ spreadsheetId: string; range: string; values: unknown[][]; valueInputOption?: string }>(
      {
        name: "Append rows",
        description: "Append rows after the last row of the table in range.",
        risk: "high",
        inputSchema: s.obj(
          { ...base, values: rows, valueInputOption: s.str("How input is interpreted", { enum: ["RAW", "USER_ENTERED"], default: "USER_ENTERED" }) },
          ["spreadsheetId", "range", "values"],
        ),
      },
      async (ctx, i) => {
        const res = await ctx.http.request<{ updates?: Record<string, unknown>; tableRange?: string }>({
          method: "POST",
          url: `${API}/${seg(i.spreadsheetId, "spreadsheetId")}/values/${encodeURIComponent(i.range)}:append`,
          headers: auth(ctx),
          query: { valueInputOption: i.valueInputOption ?? "USER_ENTERED", insertDataOption: "INSERT_ROWS" },
          json: { majorDimension: "ROWS", values: i.values },
          serviceName: "Google Sheets API",
        });
        const u = res.data.updates ?? {};
        return { tableRange: res.data.tableRange ?? null, updatedRange: u.updatedRange, updatedRows: u.updatedRows, updatedCells: u.updatedCells };
      },
    ),
    update_range: action<{ spreadsheetId: string; range: string; values: unknown[][]; valueInputOption?: string }>(
      {
        name: "Update range",
        description: "Overwrite the values in a range.",
        risk: "high",
        inputSchema: s.obj(
          { ...base, values: rows, valueInputOption: s.str("How input is interpreted", { enum: ["RAW", "USER_ENTERED"], default: "USER_ENTERED" }) },
          ["spreadsheetId", "range", "values"],
        ),
      },
      async (ctx, i) => {
        const res = await ctx.http.request<Record<string, unknown>>({
          method: "PUT",
          url: `${API}/${seg(i.spreadsheetId, "spreadsheetId")}/values/${encodeURIComponent(i.range)}`,
          headers: auth(ctx),
          query: { valueInputOption: i.valueInputOption ?? "USER_ENTERED" },
          json: { range: i.range, majorDimension: "ROWS", values: i.values },
          serviceName: "Google Sheets API",
        });
        return { updatedRange: res.data.updatedRange, updatedRows: res.data.updatedRows, updatedColumns: res.data.updatedColumns, updatedCells: res.data.updatedCells };
      },
    ),
  },
});
