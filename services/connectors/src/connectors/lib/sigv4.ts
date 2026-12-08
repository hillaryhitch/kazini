import { createHash, createHmac } from "node:crypto";

export interface AwsCreds { accessKeyId: string; secretAccessKey: string; sessionToken?: string }

const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
const sha256hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
/** RFC 3986 encoding as SigV4 requires (everything except unreserved characters). */
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * AWS Signature Version 4 for a single request. Returns the headers to add (authorization, x-amz-date,
 * x-amz-content-sha256, x-amz-security-token). `path` must already be URI-encoded exactly as it is sent; for services other than S3 the canonical
 * path is that string encoded a second time, so pass it as `canonicalPath` when the path contains escapes.
 */
export function signV4(o: {
  method: string; host: string; path: string; canonicalPath?: string; query?: Record<string, string>; headers?: Record<string, string>;
  body?: string | Buffer; /** send x-amz-content-sha256 (default true) */ contentSha256Header?: boolean; service: string; region: string; creds: AwsCreds; now?: Date;
}): Record<string, string> {
  const now = o.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const payloadHash = sha256hex(o.body ?? "");
  const withSha = o.contentSha256Header !== false;
  const headers: Record<string, string> = { host: o.host, "x-amz-date": amzDate, ...(withSha ? { "x-amz-content-sha256": payloadHash } : {}) };
  if (o.creds.sessionToken) headers["x-amz-security-token"] = o.creds.sessionToken;
  for (const [k, v] of Object.entries(o.headers ?? {})) headers[k.toLowerCase()] = v.trim().replace(/\s+/g, " ");
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalQuery = Object.entries(o.query ?? {}).map(([k, v]) => [enc(k), enc(v)] as const).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
  const canonical = [o.method.toUpperCase(), o.canonicalPath ?? o.path, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${date}/${o.region}/${o.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(canonical)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${o.creds.secretAccessKey}`, date), o.region), o.service), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");
  const out: Record<string, string> = {
    "x-amz-date": amzDate,
    ...(withSha ? { "x-amz-content-sha256": payloadHash } : {}),
    authorization: `AWS4-HMAC-SHA256 Credential=${o.creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (o.creds.sessionToken) out["x-amz-security-token"] = o.creds.sessionToken;
  return out;
}
