import { XMLParser } from "fast-xml-parser";
import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import { htmlToText } from "./lib/html.js";
import { toArray } from "./lib/util.js";

type Node = Record<string, unknown>;
const text = (v: unknown): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v === "string" || typeof v === "number") return String(v);
  if (typeof v === "object") {
    const o = v as Node;
    if ("#text" in o) return String(o["#text"]);
    if ("__cdata" in o) return String(o.__cdata);
  }
  return null;
};
const atomLink = (l: unknown): string | null => {
  const links = toArray(l as Node | Node[]);
  const alt = links.find((x) => typeof x === "object" && (!x["@_rel"] || x["@_rel"] === "alternate")) ?? links[0];
  return typeof alt === "string" ? alt : ((alt?.["@_href"] as string | undefined) ?? null);
};
const toIso = (d: string | null): string | null => {
  if (!d) return null;
  const t = Date.parse(d);
  return Number.isNaN(t) ? d : new Date(t).toISOString();
};

export function parseFeed(xml: string, limit: number, summaryChars: number) {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", cdataPropName: "__cdata", processEntities: true, htmlEntities: true });
  let doc: Node;
  try {
    doc = parser.parse(xml) as Node;
  } catch {
    throw new ConnectorError("upstream_error", "Feed is not valid XML");
  }
  const summarize = (v: unknown) => {
    const t = text(v);
    return t ? htmlToText(t).slice(0, summaryChars) : null;
  };
  const rss = doc.rss as Node | undefined;
  const rdf = doc["rdf:RDF"] as Node | undefined;
  if (rss?.channel || rdf) {
    const ch = (rss?.channel ?? rdf?.channel ?? {}) as Node;
    const items = toArray((rss ? ch.item : rdf?.item) as Node | Node[]).slice(0, limit);
    return {
      format: rss ? "rss" : "rdf",
      title: text(ch.title), link: text(ch.link), description: summarize(ch.description),
      items: items.map((it) => {
        const link = text(it.link) ?? text(it.guid);
        return {
          title: text(it.title), link, source: link, guid: text(it.guid) ?? link,
          published: toIso(text(it.pubDate) ?? text(it["dc:date"])), author: text(it.author) ?? text(it["dc:creator"]),
          summary: summarize(it["content:encoded"] ?? it.description),
          categories: toArray(it.category as unknown).map(text).filter(Boolean),
        };
      }),
    };
  }
  const feed = doc.feed as Node | undefined;
  if (feed) {
    const entries = toArray(feed.entry as Node | Node[]).slice(0, limit);
    return {
      format: "atom",
      title: text(feed.title), link: atomLink(feed.link), description: summarize(feed.subtitle),
      items: entries.map((e) => {
        const link = atomLink(e.link);
        return {
          title: text(e.title), link, source: link, guid: text(e.id) ?? link,
          published: toIso(text(e.published) ?? text(e.updated)), author: text((e.author as Node | undefined)?.name),
          summary: summarize(e.content ?? e.summary),
          categories: toArray(e.category as Node | Node[]).map((c) => (c?.["@_term"] as string | undefined) ?? null).filter(Boolean),
        };
      }),
    };
  }
  throw new ConnectorError("upstream_error", "Document is not an RSS or Atom feed");
}

export default defineConnector({
  key: "rss",
  name: "RSS / Atom Feed",
  category: "data",
  icon: "rss",
  description: "Read RSS 2.0, RDF and Atom feeds. Content is untrusted external data.",
  auth: { type: "none", fields: [] },
  actions: {
    read_feed: action<{ url: string; limit?: number; summaryChars?: number }>(
      {
        name: "Read feed",
        description: "Fetch a feed and return its latest items.",
        risk: "low",
        inputSchema: s.obj(
          { url: s.str("Feed URL", { format: "uri" }), limit: s.int("Max items", { minimum: 1, maximum: 200, default: 20 }), summaryChars: s.int("Summary length", { minimum: 50, maximum: 20000, default: 500 }) },
          ["url"],
        ),
      },
      async (ctx, i) => {
        const r = await ctx.http.request<string>({ url: i.url, responseType: "text", headers: { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5" }, serviceName: "Feed" });
        return { source: r.url, untrusted: true, ...parseFeed(r.data, i.limit ?? 20, i.summaryChars ?? 500) };
      },
    ),
  },
});
