/**
 * A Smithy HttpHandler that routes AWS SDK traffic through the SSRF-safe HttpClient, so S3 (and
 * S3-compatible endpoints) obey the same egress policy, timeouts and size caps as everything else.
 */
import { Readable } from "node:stream";
import { HttpResponse, type HttpRequest } from "@smithy/protocol-http";
import { ConnectorError } from "../../framework/errors.js";
import type { HttpClient, HttpMethod } from "../../http/client.js";

const escapeUri = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function queryString(q: HttpRequest["query"]): string {
  const parts: string[] = [];
  for (const key of Object.keys(q ?? {}).sort()) {
    const v = q[key];
    if (v === null || v === undefined) parts.push(escapeUri(key));
    else if (Array.isArray(v)) for (const item of v) parts.push(`${escapeUri(key)}=${escapeUri(item)}`);
    else parts.push(`${escapeUri(key)}=${escapeUri(v)}`);
  }
  return parts.join("&");
}

async function bodyBytes(body: unknown, cap: number): Promise<string | Uint8Array | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string" || body instanceof Uint8Array) return body;
  if (body instanceof Readable || (typeof body === "object" && Symbol.asyncIterator in (body as object))) {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of body as AsyncIterable<Uint8Array | string>) {
      const b = Buffer.from(c);
      n += b.length;
      if (n > cap) throw new ConnectorError("invalid_input", "Request body too large");
      chunks.push(b);
    }
    return Buffer.concat(chunks);
  }
  throw new ConnectorError("internal", "Unsupported request body type");
}

export class SafeSmithyHandler {
  readonly metadata = { handlerProtocol: "http/1.1" };
  constructor(private readonly http: HttpClient, private readonly maxBodyBytes = 50 * 1024 * 1024) {}

  async handle(request: HttpRequest): Promise<{ response: HttpResponse }> {
    const qs = queryString(request.query);
    const port = request.port ? `:${request.port}` : "";
    const url = `${request.protocol}//${request.hostname}${port}${request.path}${qs ? `?${qs}` : ""}`;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(request.headers)) headers[k.toLowerCase()] = v;
    const res = await this.http.request({
      method: request.method.toUpperCase() as HttpMethod,
      url,
      headers,
      body: await bodyBytes(request.body, this.maxBodyBytes),
      responseType: "buffer",
      throwOnHttpError: false,
      followRedirects: false,
      retries: 0, // the SDK has its own retry strategy
      serviceName: "S3",
    });
    return {
      response: new HttpResponse({ statusCode: res.status, headers: res.headers, body: Readable.from([res.raw]) }),
    };
  }

  updateHttpClientConfig(): void {}
  httpHandlerConfigs(): Record<string, unknown> {
    return {};
  }
  destroy(): void {}
}
