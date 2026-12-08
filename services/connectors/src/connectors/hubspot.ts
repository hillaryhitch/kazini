import { action, bearerToken, defineConnector, s } from "../framework/define.js";
import type { ActionContext } from "../framework/types.js";
import { compact, seg } from "./lib/util.js";

const API = "https://api.hubapi.com/crm/v3/objects/contacts";
const headers = (ctx: ActionContext) => ({ authorization: `Bearer ${bearerToken(ctx)}` });
const DEFAULT_PROPS = ["email", "firstname", "lastname", "phone", "company", "jobtitle", "lifecyclestage", "createdate", "lastmodifieddate"];
const props = { type: "object", minProperties: 1, additionalProperties: { type: ["string", "number", "boolean", "null"] }, description: "Contact properties, e.g. {email, firstname, lastname, phone, company}" };
const shape = (c: Record<string, unknown>) => ({ id: c.id, properties: c.properties, createdAt: c.createdAt, updatedAt: c.updatedAt, archived: c.archived ?? false });

export default defineConnector({
  key: "hubspot",
  name: "HubSpot",
  category: "crm",
  icon: "hubspot",
  description: "Create, update and search HubSpot CRM contacts (private app token).",
  auth: { type: "bearer", fields: [{ key: "token", label: "Private app access token", secret: true }] },
  actions: {
    create_contact: action<{ properties: Record<string, unknown> }>(
      { name: "Create contact", description: "Create a contact.", risk: "high", inputSchema: s.obj({ properties: props }, ["properties"]) },
      async (ctx, i) => {
        const r = await ctx.http.request<Record<string, unknown>>({ method: "POST", url: API, headers: headers(ctx), json: { properties: i.properties }, serviceName: "HubSpot API" });
        return shape(r.data);
      },
    ),
    update_contact: action<{ contactId: string; idProperty?: string; properties: Record<string, unknown> }>(
      {
        name: "Update contact",
        description: "Update a contact by id, or by email when idProperty is 'email'.",
        risk: "high",
        inputSchema: s.obj({ contactId: s.str("Contact id (or email when idProperty=email)", { minLength: 1 }), idProperty: s.str("Unique property used as id", { enum: ["hs_object_id", "email"] }), properties: props }, ["contactId", "properties"]),
      },
      async (ctx, i) => {
        const r = await ctx.http.request<Record<string, unknown>>({
          method: "PATCH", url: `${API}/${seg(i.contactId, "contactId")}`, headers: headers(ctx),
          query: compact({ idProperty: i.idProperty === "email" ? "email" : undefined }), json: { properties: i.properties }, serviceName: "HubSpot API",
        });
        return shape(r.data);
      },
    ),
    search_contacts: action<{ query?: string; filters?: Array<{ propertyName: string; operator: string; value?: string }>; properties?: string[]; limit?: number; after?: string }>(
      {
        name: "Search contacts",
        description: "Search contacts by free text and/or property filters (AND).",
        risk: "low",
        inputSchema: s.obj({
          query: s.str("Free-text search"),
          filters: s.arr(
            s.obj({ propertyName: s.str(), operator: s.str("Operator", { enum: ["EQ", "NEQ", "LT", "LTE", "GT", "GTE", "CONTAINS_TOKEN", "NOT_CONTAINS_TOKEN", "HAS_PROPERTY", "NOT_HAS_PROPERTY"] }), value: s.str() }, ["propertyName", "operator"]),
            "Property filters",
            { maxItems: 6 },
          ),
          properties: s.arr(s.str(), "Properties to return"),
          limit: s.int("Max results", { minimum: 1, maximum: 100, default: 20 }),
          after: s.str("Paging cursor"),
        }),
      },
      async (ctx, i) => {
        const r = await ctx.http.request<{ total: number; results: Array<Record<string, unknown>>; paging?: { next?: { after?: string } } }>({
          method: "POST", url: `${API}/search`, headers: headers(ctx), idempotent: true, serviceName: "HubSpot API",
          json: compact({
            query: i.query,
            filterGroups: i.filters?.length ? [{ filters: i.filters }] : undefined,
            properties: i.properties ?? DEFAULT_PROPS,
            limit: i.limit ?? 20,
            after: i.after,
          }),
        });
        return { total: r.data.total, contacts: r.data.results.map(shape), nextAfter: r.data.paging?.next?.after ?? null };
      },
    ),
    get_contact: action<{ contactId: string; properties?: string[] }>(
      { name: "Get contact", description: "Get a contact by id.", risk: "low", inputSchema: s.obj({ contactId: s.str("Contact id", { minLength: 1 }), properties: s.arr(s.str()) }, ["contactId"]) },
      async (ctx, i) => {
        const r = await ctx.http.request<Record<string, unknown>>({ url: `${API}/${seg(i.contactId, "contactId")}`, headers: headers(ctx), query: { properties: (i.properties ?? DEFAULT_PROPS).join(",") }, serviceName: "HubSpot API" });
        return shape(r.data);
      },
    ),
  },
});
