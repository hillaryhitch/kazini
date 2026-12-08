import { action, credField, credOptional, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { httpsBase, seg } from "./lib/util.js";

function sf(ctx: ActionContext) {
  const instance = httpsBase(credField(ctx, "instanceUrl"), "instanceUrl");
  const version = credOptional(ctx, "apiVersion") ?? "v62.0";
  if (!/^v\d{2}\.\d$/.test(version)) throw new ConnectorError("invalid_input", "apiVersion must look like v62.0");
  return {
    base: `${instance}/services/data/${version}`,
    headers: { authorization: `Bearer ${credField(ctx, "accessToken", "token")}` },
  };
}
const sobject = s.str("sObject API name, e.g. Account, Contact, Opportunity, My_Object__c", { pattern: "^[A-Za-z][A-Za-z0-9_]{0,79}$" });

export default defineConnector({
  key: "salesforce",
  name: "Salesforce",
  category: "crm",
  icon: "☁️",
  description: "SOQL queries and record create/update through the Salesforce REST API.",
  auth: {
    type: "oauth2",
    fields: [
      { key: "instanceUrl", label: "Instance URL, e.g. https://acme.my.salesforce.com", secret: false },
      { key: "accessToken", label: "OAuth access token", secret: true },
      { key: "apiVersion", label: "API version (default v62.0)", secret: false, optional: true },
    ],
  },
  actions: {
    soql_query: action<{ query: string; all?: boolean }>(
      {
        name: "SOQL query",
        description: "Run a SOQL query (first page, up to 2000 records).",
        risk: "low",
        inputSchema: s.obj({ query: s.str("SOQL, e.g. SELECT Id, Name FROM Account LIMIT 10", { minLength: 1, maxLength: 100000 }), all: s.bool("Include deleted/archived (queryAll)", { default: false }) }, ["query"]),
      },
      async (ctx, i) => {
        const a = sf(ctx);
        const r = await ctx.http.request<{ totalSize: number; done: boolean; records: Array<Record<string, unknown>>; nextRecordsUrl?: string }>({
          url: `${a.base}/${i.all ? "queryAll" : "query"}`, headers: a.headers, query: { q: i.query }, serviceName: "Salesforce API",
          describeError: (d) => (Array.isArray(d) ? (d[0] as { message?: string })?.message : undefined),
        });
        const records = r.data.records.map(({ attributes, ...rest }) => ({ ...rest, _type: (attributes as { type?: string } | undefined)?.type }));
        return { totalSize: r.data.totalSize, done: r.data.done, records };
      },
    ),
    get_record: action<{ sobject: string; id: string; fields?: string[] }>(
      {
        name: "Get record",
        description: "Retrieve a record by id.",
        risk: "low",
        inputSchema: s.obj({ sobject, id: s.str("Record id", { pattern: "^[A-Za-z0-9]{15,18}$" }), fields: s.arr(s.str(), "Fields to return") }, ["sobject", "id"]),
      },
      async (ctx, i) => {
        const a = sf(ctx);
        const r = await ctx.http.request<Record<string, unknown>>({
          url: `${a.base}/sobjects/${seg(i.sobject)}/${seg(i.id)}`, headers: a.headers, query: i.fields?.length ? { fields: i.fields.join(",") } : undefined, serviceName: "Salesforce API",
          describeError: (d) => (Array.isArray(d) ? (d[0] as { message?: string })?.message : undefined),
        });
        const { attributes: _a, ...rest } = r.data;
        return rest;
      },
    ),
    create_record: action<{ sobject: string; fields: Record<string, unknown> }>(
      {
        name: "Create record",
        description: "Create a record of any sObject type.",
        risk: "high",
        inputSchema: s.obj({ sobject, fields: { type: "object", minProperties: 1, additionalProperties: true, description: "Field values" } }, ["sobject", "fields"]),
      },
      async (ctx, i) => {
        const a = sf(ctx);
        const r = await ctx.http.request<{ id: string; success: boolean; errors: unknown[] }>({
          method: "POST", url: `${a.base}/sobjects/${seg(i.sobject)}`, headers: a.headers, json: i.fields, serviceName: "Salesforce API",
          describeError: (d) => (Array.isArray(d) ? (d[0] as { message?: string })?.message : undefined),
        });
        return { id: r.data.id, success: r.data.success, errors: r.data.errors ?? [] };
      },
    ),
    update_record: action<{ sobject: string; id: string; fields: Record<string, unknown> }>(
      {
        name: "Update record",
        description: "Update fields on an existing record.",
        risk: "high",
        inputSchema: s.obj({ sobject, id: s.str("Record id", { pattern: "^[A-Za-z0-9]{15,18}$" }), fields: { type: "object", minProperties: 1, additionalProperties: true } }, ["sobject", "id", "fields"]),
      },
      async (ctx, i) => {
        const a = sf(ctx);
        await ctx.http.request({
          method: "PATCH", url: `${a.base}/sobjects/${seg(i.sobject)}/${seg(i.id)}`, headers: a.headers, json: i.fields, serviceName: "Salesforce API",
          describeError: (d) => (Array.isArray(d) ? (d[0] as { message?: string })?.message : undefined),
        });
        return { id: i.id, updated: true };
      },
    ),
  },
});
