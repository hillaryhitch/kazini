import { createHash, timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import type { Dispatcher } from "undici";
import { ExecuteRequest, INTERNAL_TOKEN_HEADER } from "@kazini/shared";
import { z } from "zod";
import type { Config } from "./config.js";
import { builtinConnectors } from "./connectors/index.js";
import { ConnectorError, isConnectorError } from "./framework/errors.js";
import { executeAction } from "./framework/execute.js";
import { Registry } from "./framework/registry.js";
import { generateConnector, GenerateRequest } from "./generator/index.js";
import { HttpClient } from "./http/client.js";
import { NetPolicy, type Resolver } from "./http/ssrf.js";
import { McpCallRequest, McpListToolsRequest, mcpCallTool, mcpListTools } from "./mcp/client.js";

export interface ServerDeps {
  config: Config;
  /** Inject a DNS resolver (tests). */
  resolver?: Resolver;
  /** Inject an undici dispatcher, e.g. MockAgent (tests). */
  dispatcher?: Dispatcher;
  /** HTTP retry base delay (tests use ~1ms). */
  retryBaseDelayMs?: number;
  logger?: boolean;
}

export interface Services {
  registry: Registry;
  /** Tenant-facing egress: private ranges blocked unless CONNECTOR_ALLOW_PRIVATE_HOSTS. */
  http: HttpClient;
  /** Same rules, plus the operator's LLM gateway host; used only for platform calls to LITELLM_BASE_URL. */
  llmHttp: HttpClient;
  net: NetPolicy;
}

function tokenMatches(expected: string, given: unknown): boolean {
  if (!expected || typeof given !== "string" || !given) return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(given).digest();
  return timingSafeEqual(a, b);
}

function trustedHosts(config: Config): string[] {
  // The operator-configured LiteLLM gateway is trusted infrastructure (often on a private network).
  if (!config.litellmBaseUrl) return [];
  try {
    return [new URL(config.litellmBaseUrl).hostname];
  } catch {
    return [];
  }
}

export function buildServices(deps: ServerDeps): Services {
  // The LLM gateway host is trusted ONLY for the platform's own calls to it. Adding it to the general
  // policy would open every tenant HTTP/MCP/DB connector to that host (e.g. "localhost" in dev).
  const net = new NetPolicy({ allowPrivateHosts: deps.config.allowPrivateHosts, resolver: deps.resolver });
  const llmNet = new NetPolicy({ allowPrivateHosts: deps.config.allowPrivateHosts, trustedHosts: trustedHosts(deps.config), resolver: deps.resolver });
  const mk = (policy: NetPolicy) => new HttpClient({
    policy,
    timeoutMs: deps.config.httpTimeoutMs,
    maxResponseBytes: deps.config.maxResponseBytes,
    retries: deps.config.httpRetries,
    dispatcher: deps.dispatcher,
    baseDelayMs: deps.retryBaseDelayMs,
  });
  return { registry: new Registry(builtinConnectors), http: mk(net), llmHttp: mk(llmNet), net };
}

function apiError(code: string, message: string, details?: unknown) {
  return { error: { code, message, ...(details !== undefined ? { details } : {}) } };
}

function statusFor(code: string): number {
  switch (code) {
    case "invalid_request":
    case "invalid_input":
      return 400;
    case "not_found":
      return 404;
    case "blocked":
      return 403;
    case "timeout":
      return 504;
    case "rate_limited":
      return 429;
    case "not_configured":
      return 503;
    case "response_too_large":
      return 413;
    default:
      return 502;
  }
}

export async function buildServer(deps: ServerDeps): Promise<{ app: FastifyInstance; services: Services }> {
  const { config } = deps;
  const services = buildServices(deps);
  const app = Fastify({
    logger:
      deps.logger === false
        ? false
        : {
            level: config.logLevel,
            redact: {
              paths: ["req.headers.authorization", `req.headers["${INTERNAL_TOKEN_HEADER}"]`, "credential", "*.credential", "headers.authorization"],
              censor: "[REDACTED]",
            },
          },
    bodyLimit: config.bodyLimitBytes,
    trustProxy: false,
  });

  app.addHook("onRequest", async (req, reply) => {
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    if (req.url === "/healthz" || req.url.startsWith("/healthz?")) return;
    if (!tokenMatches(config.internalToken, req.headers[INTERNAL_TOKEN_HEADER])) {
      return reply.code(401).send(apiError("unauthorized", "Missing or invalid internal token"));
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send(apiError("invalid_request", "Invalid request body", err.issues.slice(0, 10)));
    const e = err as { statusCode?: number; code?: string; message?: string };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send(apiError(e.code ?? "bad_request", e.message ?? "Bad request"));
    app.log.error({ err: { name: (err as Error).name, message: (err as Error).message } }, "unhandled error");
    return reply.code(500).send(apiError("internal", "Internal error"));
  });

  app.get("/healthz", async () => ({ ok: true, service: "connectors", ...services.registry.stats() }));

  app.get("/connectors", async () => services.registry.catalog());

  app.get<{ Params: { key: string } }>("/connectors/:key", async (req, reply) => {
    const entry = services.registry.catalog().find((c) => c.key === req.params.key);
    if (!entry) return reply.code(404).send(apiError("not_found", `Unknown connector ${req.params.key}`));
    return entry;
  });

  app.post("/execute", async (req, reply) => {
    const parsed = ExecuteRequest.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return reply.code(400).send({ ok: false, error: `Invalid execute request: ${issue ? `${issue.path.join(".") || "(body)"} ${issue.message}` : "invalid"}`, code: "invalid_request" });
    }
    return executeAction(parsed.data, { ...services, config, logger: app.log });
  });

  const mcpRoute = async <T>(fn: () => Promise<T>) => {
    try {
      return { ok: true, output: await fn() };
    } catch (e) {
      if (e instanceof z.ZodError) return { ok: false, error: `Invalid request: ${e.issues[0]?.path.join(".")} ${e.issues[0]?.message}`, code: "invalid_request" };
      if (isConnectorError(e)) return { ok: false, error: e.message, code: e.code };
      app.log.error({ err: (e as Error)?.message }, "mcp failure");
      return { ok: false, error: "MCP request failed", code: "internal" };
    }
  };
  app.post("/mcp/list-tools", async (req) => mcpRoute(() => mcpListTools(services.http, McpListToolsRequest.parse(req.body))));
  app.post("/mcp/call", async (req) => mcpRoute(() => mcpCallTool(services.http, McpCallRequest.parse(req.body))));

  app.post("/generate", async (req, reply) => {
    const parsed = GenerateRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(apiError("invalid_request", parsed.error.issues[0]?.message ?? "Invalid request", parsed.error.issues.slice(0, 5)));
    try {
      const r = await generateConnector(parsed.data, { http: services.http, llmHttp: services.llmHttp, config, reservedKeys: new Set(services.registry.catalog().map((c) => c.key)) });
      return { ...r.manifest, generator: { warnings: r.warnings, truncated: r.truncated, totalOperations: r.totalOperations, actionCount: r.manifest.actions.length, llmPolished: r.llmPolished } };
    } catch (e) {
      const ce = isConnectorError(e) ? e : new ConnectorError("internal", "Generation failed");
      if (!isConnectorError(e)) app.log.error({ err: (e as Error)?.message }, "generate failure");
      return reply.code(statusFor(ce.code)).send(apiError(ce.code, ce.message));
    }
  });

  return { app, services };
}
