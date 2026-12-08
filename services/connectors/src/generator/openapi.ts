/**
 * Deterministic OpenAPI 3.x -> ConnectorManifest conversion.
 *
 * - Operations (GET/POST/PUT/PATCH/DELETE) become actions; key from operationId or method+path.
 * - Path + query parameters become top-level input properties; a JSON request body becomes `body`.
 * - Auth from securitySchemes (apiKey header/query, http bearer/basic, oauth2/openIdConnect).
 * - Risk: GET low, everything else high.
 * - Local $refs resolved with cycle and depth protection; schemas sanitised for ajv.
 */
import { parse as parseYaml } from "yaml";
import { ConnectorError } from "../framework/errors.js";
import { assertCompilable } from "../framework/validation.js";
import type { ConnectorManifest } from "@kazini/shared";

type Obj = Record<string, unknown>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const METHODS: Method[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
export const MAX_ACTIONS = 150;
const MAX_SCHEMA_BYTES = 40_000;
const KNOWN_FORMATS = new Set(["date", "date-time", "time", "email", "uri", "uri-reference", "uuid", "hostname", "ipv4", "ipv6", "duration", "regex"]);
const DROP_KEYS = new Set(["example", "examples", "xml", "externalDocs", "discriminator", "deprecated", "x-examples"]);

export interface ConversionResult {
  manifest: ConnectorManifest;
  warnings: string[];
  truncated: boolean;
  totalOperations: number;
}

export function parseSpecText(text: string): Obj {
  const t = text.trim();
  let doc: unknown;
  try {
    doc = t.startsWith("{") ? JSON.parse(t) : parseYaml(t, { maxAliasCount: 100, prettyErrors: false });
  } catch (e) {
    throw new ConnectorError("invalid_input", `Could not parse OpenAPI document: ${String((e as Error).message).slice(0, 200)}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new ConnectorError("invalid_input", "OpenAPI document must be an object");
  return doc as Obj;
}

function resolvePointer(root: Obj, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let cur: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    const part = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (part === "__proto__" || cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Obj)[part];
  }
  return cur;
}

/** Shallow-resolve a $ref (for parameters, requestBodies, path items). */
function deref<T = Obj>(root: Obj, node: unknown, depth = 0): T | undefined {
  if (!node || typeof node !== "object") return undefined;
  const ref = (node as Obj).$ref;
  if (typeof ref === "string") return depth > 10 ? undefined : deref<T>(root, resolvePointer(root, ref), depth + 1);
  return node as T;
}

/** Deep-resolve and sanitise a schema for JSON Schema validation. */
export function sanitizeSchema(root: Obj, schema: unknown, opts: { forRequest: boolean }, stack: string[] = [], depth = 0): Obj {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return {};
  const s = schema as Obj;
  if (typeof s.$ref === "string") {
    if (stack.includes(s.$ref) || depth > 12) return { type: "object", description: "(recursive structure)" };
    const target = resolvePointer(root, s.$ref);
    return sanitizeSchema(root, target, opts, [...stack, s.$ref], depth + 1);
  }
  const out: Obj = {};
  for (const [k, v] of Object.entries(s)) {
    if (DROP_KEYS.has(k) || k.startsWith("x-")) continue;
    if (k === "format") {
      if (typeof v === "string" && KNOWN_FORMATS.has(v)) out.format = v;
      continue;
    }
    if (k === "nullable") {
      if (v === true && typeof s.type === "string") out.type = [s.type, "null"];
      continue;
    }
    if (k === "type" && out.type) continue;
    if (k === "properties" && v && typeof v === "object") {
      const props: Obj = {};
      const dropped: string[] = [];
      for (const [pk, pv] of Object.entries(v as Obj)) {
        if (pk === "__proto__") continue;
        const ps = deref<Obj>(root, pv);
        if (opts.forRequest && ps?.readOnly === true) {
          dropped.push(pk);
          continue;
        }
        props[pk] = sanitizeSchema(root, pv, opts, stack, depth + 1);
      }
      out.properties = props;
      if (dropped.length && Array.isArray(s.required)) out.required = (s.required as string[]).filter((r) => !dropped.includes(r));
      continue;
    }
    if (k === "required" && out.required) continue;
    if ((k === "items" || k === "additionalProperties" || k === "not") && v && typeof v === "object") {
      out[k] = sanitizeSchema(root, v, opts, stack, depth + 1);
      continue;
    }
    if ((k === "allOf" || k === "anyOf" || k === "oneOf") && Array.isArray(v)) {
      out[k] = v.slice(0, 20).map((x) => sanitizeSchema(root, x, opts, stack, depth + 1));
      continue;
    }
    if (k === "readOnly" || k === "writeOnly") continue;
    out[k] = v;
  }
  if (Array.isArray(out.required) && (out.required as unknown[]).length === 0) delete out.required;
  return out;
}

function snake(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function humanize(key: string): string {
  const t = key.replace(/_/g, " ").trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export function slugKey(name: string): string {
  let k = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!/^[a-z0-9]/.test(k)) k = `api-${k}`;
  k = k.slice(0, 55).replace(/-+$/, "");
  if (k.length < 2) k = `api-${k || "custom"}`;
  return k;
}

function baseUrlFrom(doc: Obj, sourceUrl: string | undefined): string {
  const servers = Array.isArray(doc.servers) ? (doc.servers as Obj[]) : [];
  const server = servers.find((s) => typeof s?.url === "string");
  if (!server) {
    if (sourceUrl) return new URL(sourceUrl).origin;
    throw new ConnectorError("invalid_input", "OpenAPI document has no servers[].url; add one so requests have a base URL");
  }
  let url = String(server.url);
  const vars = (server.variables ?? {}) as Record<string, { default?: string }>;
  url = url.replace(/\{([^}]+)\}/g, (_m, name: string) => String(vars[name]?.default ?? ""));
  let abs: URL;
  try {
    abs = sourceUrl ? new URL(url, sourceUrl) : new URL(url);
  } catch {
    throw new ConnectorError("invalid_input", `servers[0].url "${url}" is not an absolute URL (provide openapiUrl or an absolute server URL)`);
  }
  if (abs.protocol !== "https:" && abs.protocol !== "http:") throw new ConnectorError("invalid_input", "Server URL must be http(s)");
  return `${abs.origin}${abs.pathname.replace(/\/+$/, "")}`;
}

interface AuthResult {
  auth: ConnectorManifest["auth"];
  placement?: { in: "header" | "query"; name: string; prefix: string };
}

function authFrom(doc: Obj, warnings: string[]): AuthResult {
  const schemes = ((doc.components as Obj | undefined)?.securitySchemes ?? {}) as Record<string, unknown>;
  const globalReq = Array.isArray(doc.security) ? (doc.security as Obj[]).flatMap((r) => Object.keys(r ?? {})) : [];
  const order = [...new Set([...globalReq, ...Object.keys(schemes)])];
  for (const name of order) {
    const sc = deref<Obj>(doc, schemes[name]);
    if (!sc) continue;
    const type = String(sc.type ?? "");
    if (type === "apiKey") {
      const where = String(sc.in ?? "");
      if (where !== "header" && where !== "query") {
        warnings.push(`Security scheme ${name}: apiKey in ${where} is not supported`);
        continue;
      }
      return {
        auth: { type: "api_key", fields: [{ key: "apiKey", label: `API key (${String(sc.name)})`, secret: true }] },
        placement: { in: where, name: String(sc.name ?? "X-API-Key"), prefix: "" },
      };
    }
    if (type === "http") {
      const scheme = String(sc.scheme ?? "").toLowerCase();
      if (scheme === "bearer") return { auth: { type: "bearer", fields: [{ key: "token", label: "Bearer token", secret: true }] }, placement: { in: "header", name: "Authorization", prefix: "Bearer " } };
      if (scheme === "basic") return { auth: { type: "basic", fields: [{ key: "username", label: "Username", secret: false }, { key: "password", label: "Password", secret: true }] } };
      warnings.push(`Security scheme ${name}: http ${scheme} is not supported`);
      continue;
    }
    if (type === "oauth2" || type === "openIdConnect") {
      return { auth: { type: "oauth2", fields: [{ key: "accessToken", label: "OAuth access token", secret: true }] }, placement: { in: "header", name: "Authorization", prefix: "Bearer " } };
    }
  }
  return { auth: { type: "none", fields: [] } };
}

function jsonBodySchema(root: Obj, rb: Obj | undefined): { schema?: Obj; required: boolean; nonJson: boolean } {
  if (!rb) return { required: false, nonJson: false };
  const content = (rb.content ?? {}) as Record<string, Obj>;
  const jsonKey = Object.keys(content).find((ct) => /^application\/(.+\+)?json/i.test(ct) || ct === "*/*");
  if (!jsonKey) return { required: false, nonJson: Object.keys(content).length > 0 };
  return { schema: sanitizeSchema(root, content[jsonKey]?.schema ?? {}, { forRequest: true }), required: rb.required === true, nonJson: false };
}

function boundSchema(schema: Obj, label: string, warnings: string[]): Obj {
  if (JSON.stringify(schema).length > MAX_SCHEMA_BYTES) {
    warnings.push(`${label}: schema too large, simplified`);
    return { type: schema.type === "array" ? "array" : "object", description: typeof schema.description === "string" ? schema.description : undefined };
  }
  return schema;
}

export function convertOpenApi(doc: Obj, opts: { name: string; sourceUrl?: string; reservedKeys?: Set<string> }): ConversionResult {
  const version = String(doc.openapi ?? "");
  if (!version.startsWith("3.")) {
    throw new ConnectorError("invalid_input", doc.swagger ? "Swagger 2.0 is not supported; convert to OpenAPI 3.x first" : "Not an OpenAPI 3.x document (missing openapi: 3.x)");
  }
  const warnings: string[] = [];
  const baseUrl = baseUrlFrom(doc, opts.sourceUrl);
  const { auth, placement } = authFrom(doc, warnings);
  const authParamName = placement?.name.toLowerCase();
  const paths = (doc.paths ?? {}) as Record<string, unknown>;
  const actions: ConnectorManifest["actions"] = [];
  const httpActions: NonNullable<ConnectorManifest["http"]>["actions"] = {};
  const usedKeys = new Set<string>();
  let total = 0;

  for (const [path, rawItem] of Object.entries(paths)) {
    const item = deref<Obj>(doc, rawItem);
    if (!item || !path.startsWith("/")) continue;
    const pathParams = Array.isArray(item.parameters) ? (item.parameters as unknown[]) : [];
    for (const method of METHODS) {
      const op = deref<Obj>(doc, item[method.toLowerCase()]);
      if (!op) continue;
      total++;
      if (actions.length >= MAX_ACTIONS) continue;

      let key = snake(typeof op.operationId === "string" && op.operationId ? op.operationId : `${method}_${path.replace(/\{([^}]+)\}/g, "by_$1")}`).slice(0, 80) || `${method.toLowerCase()}_op`;
      if (!/^[a-z0-9]/.test(key)) key = `op_${key}`.slice(0, 80);
      let unique = key;
      for (let n = 2; usedKeys.has(unique); n++) unique = `${key.slice(0, 76)}_${n}`;
      usedKeys.add(unique);

      const merged = new Map<string, Obj>();
      for (const p of [...pathParams, ...(Array.isArray(op.parameters) ? (op.parameters as unknown[]) : [])]) {
        const pr = deref<Obj>(doc, p);
        if (!pr || typeof pr.name !== "string") continue;
        merged.set(`${String(pr.in)}:${pr.name}`, pr);
      }
      const properties: Obj = {};
      const required: string[] = [];
      const query: string[] = [];
      for (const pr of merged.values()) {
        const name = pr.name as string;
        const where = String(pr.in);
        if (where === "header" || where === "cookie") {
          if (name.toLowerCase() !== authParamName && !/^(authorization|accept|content-type)$/i.test(name)) warnings.push(`${unique}: ${where} parameter "${name}" is not supported and was skipped`);
          continue;
        }
        if (where === "query" && placement?.in === "query" && name.toLowerCase() === authParamName) continue;
        if (where !== "path" && where !== "query") continue;
        if (properties[name] !== undefined || name === "body") {
          warnings.push(`${unique}: parameter "${name}" conflicts with another input and was skipped`);
          continue;
        }
        const schema = sanitizeSchema(doc, pr.schema ?? { type: "string" }, { forRequest: true });
        properties[name] = { ...schema, ...(typeof pr.description === "string" ? { description: pr.description.slice(0, 500) } : {}) };
        if (where === "path" || pr.required === true) required.push(name);
        if (where === "query") query.push(name);
      }
      // Path placeholders without a declared parameter still need an input.
      for (const m of path.matchAll(/\{([^}]+)\}/g)) {
        const name = m[1]!;
        if (!properties[name]) {
          properties[name] = { type: "string" };
          required.push(name);
        }
      }
      const rb = jsonBodySchema(doc, deref<Obj>(doc, op.requestBody));
      if (rb.nonJson) warnings.push(`${unique}: non-JSON request body is not supported; body omitted`);
      const hasBody = Boolean(rb.schema) && method !== "GET" && method !== "DELETE";
      if (hasBody) {
        properties.body = boundSchema(rb.schema!, unique, warnings);
        if (rb.required) required.push("body");
      }
      let inputSchema: Obj = { type: "object", properties, additionalProperties: false, ...(required.length ? { required: [...new Set(required)] } : {}) };
      try {
        assertCompilable(inputSchema);
      } catch {
        warnings.push(`${unique}: input schema could not be compiled and was relaxed`);
        inputSchema = { type: "object", additionalProperties: true };
      }
      const summary = typeof op.summary === "string" ? op.summary.trim() : "";
      const description = typeof op.description === "string" ? op.description.trim() : "";
      actions.push({
        key: unique,
        name: (summary || humanize(unique)).slice(0, 120),
        description: (description || summary || `${method} ${path}`).replace(/\s+/g, " ").slice(0, 500),
        risk: method === "GET" ? "low" : "high",
        inputSchema,
      });
      httpActions[unique] = { method, path, query, body: hasBody ? "json" : "none" };
    }
  }
  if (!actions.length) throw new ConnectorError("invalid_input", "No supported operations found in the OpenAPI document");
  const truncated = total > actions.length;
  if (truncated) warnings.push(`Only the first ${MAX_ACTIONS} of ${total} operations were converted`);

  let key = slugKey(opts.name);
  if (opts.reservedKeys?.has(key)) key = `${key}-custom`;
  const info = (doc.info ?? {}) as Obj;
  const manifest: ConnectorManifest = {
    key,
    name: opts.name.slice(0, 100),
    category: "custom",
    icon: "🔌",
    description: (typeof info.description === "string" && info.description.trim() ? info.description : typeof info.title === "string" ? info.title : opts.name).replace(/\s+/g, " ").slice(0, 500),
    auth,
    actions,
    http: { baseUrl, actions: httpActions, ...(placement ? { authPlacement: placement } : {}) },
  };
  return { manifest, warnings: warnings.slice(0, 100), truncated, totalOperations: total };
}
