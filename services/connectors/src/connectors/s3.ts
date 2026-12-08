import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client, S3ServiceException } from "@aws-sdk/client-s3";
import { action, credField, credOptional, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { SafeSmithyHandler } from "./lib/smithy-handler.js";

function client(ctx: ActionContext): S3Client {
  const endpoint = credOptional(ctx, "endpoint");
  if (endpoint && !/^https?:\/\//.test(endpoint)) throw new ConnectorError("invalid_input", "endpoint must be an http(s) URL");
  return new S3Client({
    region: credOptional(ctx, "region") ?? "us-east-1",
    endpoint,
    forcePathStyle: credOptional(ctx, "forcePathStyle") === "true" || Boolean(endpoint),
    credentials: { accessKeyId: credField(ctx, "accessKeyId"), secretAccessKey: credField(ctx, "secretAccessKey"), sessionToken: credOptional(ctx, "sessionToken") },
    requestHandler: new SafeSmithyHandler(ctx.http) as never,
    maxAttempts: 3,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ConnectorError) throw e;
    if (e instanceof S3ServiceException) {
      const status = e.$metadata?.httpStatusCode;
      throw new ConnectorError(status === 404 || e.name === "NoSuchKey" || e.name === "NoSuchBucket" ? "not_found" : "upstream_error", `S3 error ${e.name}${status ? ` (HTTP ${status})` : ""}`);
    }
    throw new ConnectorError("upstream_error", `S3 request failed: ${(e as Error).name ?? "error"}`);
  }
}

const bucket = s.str("Bucket name", { pattern: "^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$" });
const key = s.str("Object key", { minLength: 1, maxLength: 1024 });
const TEXT_TYPES = /^(text\/|application\/(json|xml|csv|x-ndjson|yaml|javascript))/;

export default defineConnector({
  key: "s3",
  name: "Amazon S3",
  category: "storage",
  icon: "🪣",
  description: "Put, get, list and delete objects in Amazon S3 or S3-compatible storage (MinIO, R2, Wasabi).",
  auth: {
    type: "custom",
    fields: [
      { key: "accessKeyId", label: "Access key id", secret: false },
      { key: "secretAccessKey", label: "Secret access key", secret: true },
      { key: "region", label: "Region (default us-east-1)", secret: false, optional: true },
      { key: "sessionToken", label: "Session token", secret: true, optional: true },
      { key: "endpoint", label: "Custom endpoint URL (S3-compatible)", secret: false, optional: true },
      { key: "forcePathStyle", label: "Path-style addressing true/false", secret: false, optional: true },
    ],
  },
  actions: {
    put_object: action<{ bucket: string; key: string; content: string; encoding?: "utf8" | "base64"; contentType?: string; metadata?: Record<string, string> }>(
      {
        name: "Put object",
        description: "Upload text or base64 content as an object (overwrites existing keys).",
        risk: "high",
        inputSchema: s.obj(
          {
            bucket, key,
            content: s.str("Content", { maxLength: 10_000_000 }),
            encoding: s.str("Content encoding", { enum: ["utf8", "base64"], default: "utf8" }),
            contentType: s.str("MIME type", { default: "text/plain; charset=utf-8" }),
            metadata: { type: "object", additionalProperties: { type: "string" }, maxProperties: 20 },
          },
          ["bucket", "key", "content"],
        ),
      },
      async (ctx, i) => {
        const body = Buffer.from(i.content, i.encoding === "base64" ? "base64" : "utf8");
        const r = await run(() => client(ctx).send(new PutObjectCommand({ Bucket: i.bucket, Key: i.key, Body: body, ContentType: i.contentType ?? "text/plain; charset=utf-8", Metadata: i.metadata })));
        return { bucket: i.bucket, key: i.key, etag: r.ETag ?? null, versionId: r.VersionId ?? null, size: body.length };
      },
    ),
    get_object: action<{ bucket: string; key: string; encoding?: "auto" | "utf8" | "base64" }>(
      {
        name: "Get object",
        description: "Download an object (text returned as UTF-8, binary as base64). Size-capped.",
        risk: "low",
        inputSchema: s.obj({ bucket, key, encoding: s.str("Output encoding", { enum: ["auto", "utf8", "base64"], default: "auto" }) }, ["bucket", "key"]),
      },
      async (ctx, i) => {
        const r = await run(() => client(ctx).send(new GetObjectCommand({ Bucket: i.bucket, Key: i.key })));
        const bytes = Buffer.from((await r.Body?.transformToByteArray()) ?? new Uint8Array());
        const asText = i.encoding === "utf8" || (i.encoding !== "base64" && TEXT_TYPES.test(r.ContentType ?? ""));
        return {
          bucket: i.bucket, key: i.key, contentType: r.ContentType ?? null, size: bytes.length, etag: r.ETag ?? null, lastModified: r.LastModified?.toISOString() ?? null,
          encoding: asText ? "utf8" : "base64", content: bytes.toString(asText ? "utf8" : "base64"), metadata: r.Metadata ?? {},
        };
      },
    ),
    list_objects: action<{ bucket: string; prefix?: string; maxKeys?: number; continuationToken?: string }>(
      {
        name: "List objects",
        description: "List objects under a prefix.",
        risk: "low",
        inputSchema: s.obj({ bucket, prefix: s.str("Key prefix"), maxKeys: s.int("Max keys", { minimum: 1, maximum: 1000, default: 100 }), continuationToken: s.str() }, ["bucket"]),
      },
      async (ctx, i) => {
        const r = await run(() => client(ctx).send(new ListObjectsV2Command({ Bucket: i.bucket, Prefix: i.prefix, MaxKeys: i.maxKeys ?? 100, ContinuationToken: i.continuationToken })));
        return {
          objects: (r.Contents ?? []).map((o) => ({ key: o.Key, size: o.Size, lastModified: o.LastModified?.toISOString() ?? null, etag: o.ETag })),
          isTruncated: Boolean(r.IsTruncated),
          nextContinuationToken: r.NextContinuationToken ?? null,
        };
      },
    ),
    delete_object: action<{ bucket: string; key: string }>(
      { name: "Delete object", description: "Delete an object.", risk: "high", inputSchema: s.obj({ bucket, key }, ["bucket", "key"]) },
      async (ctx, i) => {
        const r = await run(() => client(ctx).send(new DeleteObjectCommand({ Bucket: i.bucket, Key: i.key })));
        return { bucket: i.bucket, key: i.key, deleted: true, versionId: r.VersionId ?? null };
      },
    ),
  },
});
