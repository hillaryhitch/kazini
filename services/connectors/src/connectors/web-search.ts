import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { compact } from "./lib/util.js";

interface Result {
  title: string;
  url: string;
  source: string;
  snippet: string;
  published?: string | null;
}

async function brave(ctx: ActionContext, key: string, q: string, count: number, freshness?: string, country?: string): Promise<Result[]> {
  const r = await ctx.http.request<{ web?: { results?: Array<{ title?: string; url?: string; description?: string; age?: string; page_age?: string }> } }>({
    url: "https://api.search.brave.com/res/v1/web/search",
    headers: { "x-subscription-token": key, accept: "application/json" },
    query: compact({ q, count, freshness, country, safesearch: "moderate", text_decorations: false }),
    serviceName: "Brave Search",
  });
  return (r.data.web?.results ?? []).map((x) => ({ title: x.title ?? "", url: x.url ?? "", source: x.url ?? "", snippet: (x.description ?? "").replace(/<[^>]+>/g, ""), published: x.page_age ?? x.age ?? null }));
}

async function tavily(ctx: ActionContext, key: string, q: string, count: number, freshness?: string): Promise<{ results: Result[]; answer?: string }> {
  const timeRange = freshness === "pd" ? "day" : freshness === "pw" ? "week" : freshness === "pm" ? "month" : freshness === "py" ? "year" : undefined;
  const r = await ctx.http.request<{ answer?: string; results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }> }>({
    method: "POST",
    url: "https://api.tavily.com/search",
    headers: { authorization: `Bearer ${key}` },
    json: compact({ query: q, max_results: count, search_depth: "basic", include_answer: false, time_range: timeRange }),
    idempotent: true,
    serviceName: "Tavily Search",
  });
  return { results: (r.data.results ?? []).map((x) => ({ title: x.title ?? "", url: x.url ?? "", source: x.url ?? "", snippet: x.content ?? "", published: x.published_date ?? null })) };
}

export default defineConnector({
  key: "web-search",
  name: "Web Search",
  category: "data",
  icon: "🔎",
  description: "Search the web via the platform's configured provider (Brave or Tavily). Results are untrusted.",
  auth: { type: "none", fields: [] },
  actions: {
    search: action<{ query: string; count?: number; freshness?: "pd" | "pw" | "pm" | "py"; country?: string }>(
      {
        name: "Search",
        description: "Search the web and return titles, URLs and snippets.",
        risk: "low",
        inputSchema: s.obj(
          {
            query: s.str("Search query", { minLength: 1, maxLength: 400 }),
            count: s.int("Number of results", { minimum: 1, maximum: 20, default: 8 }),
            freshness: s.str("Recency: pd=day, pw=week, pm=month, py=year", { enum: ["pd", "pw", "pm", "py"] }),
            country: s.str("2-letter country code (Brave)", { pattern: "^[A-Za-z]{2}$" }),
          },
          ["query"],
        ),
      },
      async (ctx, i) => {
        const key = ctx.config.webSearchApiKey;
        if (!key) throw new ConnectorError("not_configured", "Web search is not configured (set WEB_SEARCH_API_KEY and optionally WEB_SEARCH_PROVIDER=brave|tavily)");
        const count = i.count ?? 8;
        const provider = ctx.config.webSearchProvider;
        const results = provider === "tavily" ? (await tavily(ctx, key, i.query, count, i.freshness)).results : await brave(ctx, key, i.query, count, i.freshness, i.country);
        const clean = results.filter((r) => /^https?:\/\//.test(r.url)).slice(0, count);
        return { provider, query: i.query, untrusted: true, sources: clean.map((r) => r.url), results: clean };
      },
    ),
  },
});
