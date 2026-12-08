import { PDFParse } from "pdf-parse";
import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";

export async function extractPdfText(data: Uint8Array, maxPages: number, maxChars: number) {
  if (data.length < 5 || Buffer.from(data.subarray(0, 5)).toString("latin1") !== "%PDF-") throw new ConnectorError("invalid_input", "Content is not a PDF");
  const parser = new PDFParse({ data });
  try {
    const r = await parser.getText({ first: maxPages });
    const text = r.text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    return { pages: r.total, pagesParsed: Math.min(r.total, maxPages), text: text.slice(0, maxChars), length: text.length, truncated: text.length > maxChars || r.total > maxPages };
  } catch (e) {
    if (e instanceof ConnectorError) throw e;
    throw new ConnectorError("upstream_error", `Could not parse PDF: ${((e as Error).message ?? "error").slice(0, 160)}`);
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}

export default defineConnector({
  key: "pdf-extract",
  name: "PDF Text Extract",
  category: "data",
  icon: "📕",
  description: "Extract text from a PDF given by URL or base64. Content is untrusted.",
  auth: { type: "none", fields: [] },
  actions: {
    extract_text: action<{ url?: string; base64?: string; maxPages?: number; maxChars?: number }>(
      {
        name: "Extract text",
        description: "Return the text of the first N pages of a PDF.",
        risk: "low",
        inputSchema: s.obj({
          url: s.str("PDF URL", { format: "uri" }),
          base64: s.str("PDF bytes, base64", { maxLength: 14_000_000 }),
          maxPages: s.int("Max pages", { minimum: 1, maximum: 500, default: 50 }),
          maxChars: s.int("Max characters", { minimum: 100, maximum: 2_000_000, default: 100_000 }),
        }),
      },
      async (ctx, i) => {
        if (!i.url === !i.base64) throw new ConnectorError("invalid_input", "Provide exactly one of url or base64");
        let bytes: Uint8Array;
        let source: string | null = null;
        if (i.url) {
          const r = await ctx.http.request<Buffer>({ url: i.url, responseType: "buffer", headers: { accept: "application/pdf,*/*;q=0.5" }, serviceName: "PDF download" });
          bytes = new Uint8Array(r.data);
          source = r.url;
        } else {
          bytes = new Uint8Array(Buffer.from(i.base64!, "base64"));
        }
        return { source, untrusted: true, ...(await extractPdfText(bytes, i.maxPages ?? 50, i.maxChars ?? 100_000)) };
      },
    ),
  },
});
