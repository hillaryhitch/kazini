import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";

const STRIP = "script,style,noscript,template,iframe,object,embed,svg,canvas,link[rel=preload],meta[http-equiv]";

export function extractMainText(html: string, url: string, opts: { maxChars: number; includeLinks: boolean }) {
  const { document } = parseHTML(html);
  for (const el of document.querySelectorAll(STRIP)) el.remove();
  const links: Array<{ text: string; href: string }> = [];
  if (opts.includeLinks) {
    const seen = new Set<string>();
    for (const a of document.querySelectorAll("a[href]")) {
      try {
        const href = new URL(a.getAttribute("href") ?? "", url);
        if (!/^https?:$/.test(href.protocol) || seen.has(href.href)) continue;
        seen.add(href.href);
        links.push({ text: (a.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 200), href: href.href });
        if (links.length >= 100) break;
      } catch {
        /* ignore bad hrefs */
      }
    }
  }
  const pageTitle = (document.querySelector("title")?.textContent ?? "").trim() || null;
  const lang = document.documentElement?.getAttribute("lang") ?? null;
  let article: { title?: string | null; byline?: string | null; excerpt?: string | null; siteName?: string | null; textContent?: string | null; publishedTime?: string | null } | null = null;
  try {
    article = new Readability(document as unknown as Document, { charThreshold: 200 }).parse();
  } catch {
    article = null;
  }
  const raw = article?.textContent ?? document.body?.textContent ?? "";
  const textAll = raw.replace(/[ \t\f\v]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();
  return {
    title: article?.title || pageTitle,
    byline: article?.byline ?? null,
    siteName: article?.siteName ?? null,
    publishedTime: article?.publishedTime ?? null,
    excerpt: article?.excerpt ?? null,
    lang,
    text: textAll.slice(0, opts.maxChars),
    length: textAll.length,
    truncated: textAll.length > opts.maxChars,
    ...(opts.includeLinks ? { links } : {}),
  };
}

export default defineConnector({
  key: "web-scrape",
  name: "Web Scrape",
  category: "data",
  icon: "googlechrome",
  description: "Fetch a web page and extract its main readable text (scripts never executed). Content is untrusted.",
  auth: { type: "none", fields: [] },
  actions: {
    scrape: action<{ url: string; maxChars?: number; includeLinks?: boolean }>(
      {
        name: "Scrape page",
        description: "Fetch a URL and return the main article text, title and optional links.",
        risk: "low",
        inputSchema: s.obj(
          { url: s.str("Page URL", { format: "uri" }), maxChars: s.int("Max text characters", { minimum: 200, maximum: 500000, default: 20000 }), includeLinks: s.bool("Include links", { default: false }) },
          ["url"],
        ),
      },
      async (ctx, i) => {
        const r = await ctx.http.request<string>({
          url: i.url,
          responseType: "text",
          headers: { accept: "text/html,application/xhtml+xml;q=0.9,text/plain;q=0.8", "accept-language": "en,sw;q=0.8,*;q=0.5" },
          serviceName: "Web page",
        });
        const ct = (r.headers["content-type"] ?? "").toLowerCase();
        if (ct && !/(text\/html|application\/xhtml|text\/plain)/.test(ct)) throw new ConnectorError("unsupported", `Unsupported content type ${ct.split(";")[0]} (use pdf-extract for PDFs)`);
        const base = { source: r.url, untrusted: true, status: r.status, fetchedAt: new Date().toISOString() };
        if (ct.startsWith("text/plain")) {
          const max = i.maxChars ?? 20000;
          return { ...base, title: null, text: r.data.slice(0, max), length: r.data.length, truncated: r.data.length > max };
        }
        return { ...base, ...extractMainText(r.data, r.url, { maxChars: i.maxChars ?? 20000, includeLinks: i.includeLinks ?? false }) };
      },
    ),
  },
});
