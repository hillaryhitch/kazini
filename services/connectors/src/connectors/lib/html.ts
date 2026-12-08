import { parseHTML } from "linkedom";

/** Strip tags from an HTML fragment and collapse whitespace (no script execution — pure parse). */
export function htmlToText(html: string): string {
  if (!/[<&]/.test(html)) return html.replace(/\s+/g, " ").trim();
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  for (const el of document.querySelectorAll("script,style,noscript,template")) el.remove();
  return (document.body?.textContent ?? "").replace(/\s+/g, " ").trim();
}
