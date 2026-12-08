import { action, bearerToken, defineConnector, s } from "../framework/define.js";
import type { ActionContext } from "../framework/types.js";
import { compact, seg } from "./lib/util.js";

const API = "https://api.airtable.com/v0";
const headers = (ctx: ActionContext) => ({ authorization: `Bearer ${bearerToken(ctx)}` });
const loc = { baseId: s.str("Base id (app…)", { pattern: "^app[A-Za-z0-9]{3,}$" }), table: s.str("Table id (tbl…) or name", { minLength: 1 }) };
const tableUrl = (i: { baseId: string; table: string }) => `${API}/${seg(i.baseId, "baseId")}/${seg(i.table, "table")}`;
const fields = { type: "object", additionalProperties: true, description: "Field name -> value" };

export default defineConnector({
  key: "airtable",
  name: "Airtable",
  category: "database",
  icon: "airtable",
  description: "List, create and update Airtable records (personal access token).",
  auth: { type: "bearer", fields: [{ key: "token", label: "Personal access token (pat…)", secret: true }] },
  actions: {
    list_records: action<{ baseId: string; table: string; view?: string; filterByFormula?: string; maxRecords?: number; pageSize?: number; offset?: string; fields?: string[] }>(
      {
        name: "List records",
        description: "List records with an optional view and filter formula.",
        risk: "low",
        inputSchema: s.obj(
          {
            ...loc,
            view: s.str("View name or id"),
            filterByFormula: s.str("Formula, e.g. {Status}='Open'"),
            maxRecords: s.int("Max records", { minimum: 1, maximum: 1000, default: 100 }),
            pageSize: s.int("Page size", { minimum: 1, maximum: 100, default: 100 }),
            offset: s.str("Pagination offset"),
            fields: s.arr(s.str(), "Only these fields"),
          },
          ["baseId", "table"],
        ),
      },
      async (ctx, i) => {
        const r = await ctx.http.request<{ records: Array<Record<string, unknown>>; offset?: string }>({
          url: tableUrl(i), headers: headers(ctx), serviceName: "Airtable API",
          query: compact({ view: i.view, filterByFormula: i.filterByFormula, maxRecords: i.maxRecords ?? 100, pageSize: i.pageSize ?? 100, offset: i.offset, "fields[]": i.fields }),
        });
        return { records: r.data.records.map((x) => ({ id: x.id, createdTime: x.createdTime, fields: x.fields })), offset: r.data.offset ?? null };
      },
    ),
    create_records: action<{ baseId: string; table: string; records: Array<Record<string, unknown>>; typecast?: boolean }>(
      {
        name: "Create records",
        description: "Create up to 10 records.",
        risk: "high",
        inputSchema: s.obj({ ...loc, records: s.arr(fields, "Records' field values", { minItems: 1, maxItems: 10 }), typecast: s.bool("Let Airtable convert values", { default: false }) }, ["baseId", "table", "records"]),
      },
      async (ctx, i) => {
        const r = await ctx.http.request<{ records: Array<Record<string, unknown>> }>({
          method: "POST", url: tableUrl(i), headers: headers(ctx), serviceName: "Airtable API",
          json: { records: i.records.map((f) => ({ fields: f })), typecast: i.typecast ?? false },
        });
        return { records: r.data.records.map((x) => ({ id: x.id, createdTime: x.createdTime, fields: x.fields })) };
      },
    ),
    update_record: action<{ baseId: string; table: string; recordId: string; fields: Record<string, unknown>; typecast?: boolean }>(
      {
        name: "Update record",
        description: "Update fields on one record (fields not given are left unchanged).",
        risk: "high",
        inputSchema: s.obj({ ...loc, recordId: s.str("Record id (rec…)", { pattern: "^rec[A-Za-z0-9]{3,}$" }), fields: { ...fields, minProperties: 1 }, typecast: s.bool() }, ["baseId", "table", "recordId", "fields"]),
      },
      async (ctx, i) => {
        const r = await ctx.http.request<Record<string, unknown>>({
          method: "PATCH", url: `${tableUrl(i)}/${seg(i.recordId, "recordId")}`, headers: headers(ctx), serviceName: "Airtable API",
          json: { fields: i.fields, typecast: i.typecast ?? false },
        });
        return { id: r.data.id, fields: r.data.fields };
      },
    ),
  },
});
