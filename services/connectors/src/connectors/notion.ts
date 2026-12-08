import { action, bearerToken, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { compact, seg } from "./lib/util.js";

const API = "https://api.notion.com/v1";
const VERSION = "2022-06-28";
const headers = (ctx: ActionContext) => ({ authorization: `Bearer ${bearerToken(ctx)}`, "notion-version": VERSION });

function plainTitle(props: Record<string, unknown> | undefined): string | null {
  for (const p of Object.values(props ?? {})) {
    const v = p as { type?: string; title?: Array<{ plain_text?: string }> };
    if (v.type === "title") return (v.title ?? []).map((t) => t.plain_text ?? "").join("");
  }
  return null;
}

function simplifyProps(props: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, raw] of Object.entries(props ?? {})) {
    const p = raw as Record<string, unknown> & { type?: string };
    const v = p.type ? p[p.type] : undefined;
    switch (p.type) {
      case "title":
      case "rich_text":
        out[k] = ((v as Array<{ plain_text?: string }>) ?? []).map((t) => t.plain_text ?? "").join("");
        break;
      case "select":
      case "status":
        out[k] = (v as { name?: string } | null)?.name ?? null;
        break;
      case "multi_select":
        out[k] = ((v as Array<{ name?: string }>) ?? []).map((o) => o.name);
        break;
      case "date":
        out[k] = v ?? null;
        break;
      case "people":
        out[k] = ((v as Array<{ id: string; name?: string }>) ?? []).map((u) => u.name ?? u.id);
        break;
      case "relation":
        out[k] = ((v as Array<{ id: string }>) ?? []).map((r) => r.id);
        break;
      case "formula":
      case "rollup": {
        const f = v as Record<string, unknown> & { type?: string };
        out[k] = f?.type ? f[f.type] : null;
        break;
      }
      default:
        out[k] = v ?? null;
    }
  }
  return out;
}

function shapePage(p: Record<string, unknown>) {
  const props = p.properties as Record<string, unknown> | undefined;
  return { id: p.id, url: p.url, createdTime: p.created_time, lastEditedTime: p.last_edited_time, archived: p.archived, title: plainTitle(props), properties: simplifyProps(props) };
}

function paragraphs(text: string) {
  return text
    .split(/\n{2,}/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 100)
    .map((t) => ({ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: t.slice(0, 2000) } }] } }));
}

export default defineConnector({
  key: "notion",
  name: "Notion",
  category: "productivity",
  icon: "notion",
  description: "Query databases, search and create pages in Notion (internal integration token).",
  auth: { type: "bearer", fields: [{ key: "token", label: "Integration secret (ntn_…/secret_…)", secret: true }] },
  actions: {
    query_database: action<{ databaseId: string; filter?: unknown; sorts?: unknown[]; pageSize?: number; startCursor?: string }>(
      {
        name: "Query database",
        description: "Query a database with optional Notion filter and sorts; returns simplified properties.",
        risk: "low",
        inputSchema: s.obj(
          {
            databaseId: s.str("Database id", { minLength: 1 }),
            filter: s.map("Notion filter object"),
            sorts: s.arr({ type: "object" }, "Notion sorts"),
            pageSize: s.int("Page size", { minimum: 1, maximum: 100, default: 50 }),
            startCursor: s.str("Pagination cursor"),
          },
          ["databaseId"],
        ),
      },
      async (ctx, i) => {
        const res = await ctx.http.request<{ results?: Array<Record<string, unknown>>; next_cursor?: string | null; has_more?: boolean }>({
          method: "POST",
          url: `${API}/databases/${seg(i.databaseId, "databaseId")}/query`,
          headers: headers(ctx),
          json: compact({ filter: i.filter, sorts: i.sorts, page_size: i.pageSize ?? 50, start_cursor: i.startCursor }),
          idempotent: true,
          serviceName: "Notion API",
        });
        return { pages: (res.data.results ?? []).map(shapePage), nextCursor: res.data.next_cursor ?? null, hasMore: Boolean(res.data.has_more) };
      },
    ),
    search: action<{ query?: string; filterType?: "page" | "database"; pageSize?: number }>(
      {
        name: "Search",
        description: "Search pages and databases shared with the integration.",
        risk: "low",
        inputSchema: s.obj({
          query: s.str("Search text"),
          filterType: s.str("Only pages or databases", { enum: ["page", "database"] }),
          pageSize: s.int("Page size", { minimum: 1, maximum: 100, default: 20 }),
        }),
      },
      async (ctx, i) => {
        const res = await ctx.http.request<{ results?: Array<Record<string, unknown>> }>({
          method: "POST",
          url: `${API}/search`,
          headers: headers(ctx),
          json: compact({ query: i.query, page_size: i.pageSize ?? 20, filter: i.filterType ? { property: "object", value: i.filterType } : undefined }),
          idempotent: true,
          serviceName: "Notion API",
        });
        return {
          results: (res.data.results ?? []).map((r) =>
            r.object === "database"
              ? { object: "database", id: r.id, url: r.url, title: ((r.title as Array<{ plain_text?: string }>) ?? []).map((t) => t.plain_text).join("") }
              : { object: "page", ...shapePage(r) },
          ),
        };
      },
    ),
    create_page: action<{ databaseId?: string; parentPageId?: string; title: string; titleProperty?: string; properties?: Record<string, unknown>; content?: string; children?: unknown[] }>(
      {
        name: "Create page",
        description: "Create a page in a database (with properties) or under a parent page, with optional text content.",
        risk: "high",
        inputSchema: s.obj(
          {
            databaseId: s.str("Parent database id"),
            parentPageId: s.str("Parent page id (when not in a database)"),
            title: s.str("Page title", { minLength: 1, maxLength: 2000 }),
            titleProperty: s.str("Name of the title property in the database", { default: "Name" }),
            properties: s.map("Extra Notion property values (raw Notion format)"),
            content: s.str("Plain text content; blank lines separate paragraphs", { maxLength: 200000 }),
            children: s.arr({ type: "object" }, "Raw Notion blocks", { maxItems: 100 }),
          },
          ["title"],
        ),
      },
      async (ctx, i) => {
        if (!i.databaseId === !i.parentPageId) throw new ConnectorError("invalid_input", "Provide exactly one of databaseId or parentPageId");
        const titleValue = { title: [{ type: "text", text: { content: i.title } }] };
        const body = i.databaseId
          ? { parent: { database_id: i.databaseId }, properties: { ...(i.properties ?? {}), [i.titleProperty ?? "Name"]: titleValue } }
          : { parent: { page_id: i.parentPageId }, properties: { title: titleValue } };
        const children = [...(i.content ? paragraphs(i.content) : []), ...(i.children ?? [])].slice(0, 100);
        const res = await ctx.http.request<Record<string, unknown>>({
          method: "POST",
          url: `${API}/pages`,
          headers: headers(ctx),
          json: { ...body, ...(children.length ? { children } : {}) },
          serviceName: "Notion API",
        });
        return shapePage(res.data);
      },
    ),
  },
});
