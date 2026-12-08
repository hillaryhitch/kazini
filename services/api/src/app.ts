import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { ZodError } from "zod";
import { can, stripFinancial } from "@kazini/shared";
import { appDatabaseUrl, loadConfig, type AppConfig } from "./config.js";
import { createDatabase } from "./db/client.js";
import type { AppServices } from "./lib/context.js";
import { AppError, validationError } from "./lib/errors.js";
import { BullEnqueuer } from "./lib/queue.js";
import { HttpConnectorsClient } from "./lib/connectors.js";
import { Vault } from "./lib/vault.js";
import { createKeyProvider } from "./lib/key-provider.js";
import { createEmbedder } from "./lib/embeddings.js";
import { registerAuthGuard, SESSION_COOKIE } from "./lib/auth.js";
import { sha256 } from "./lib/crypto.js";
import { writeAudit } from "./lib/audit.js";
import { startScheduler } from "./lib/scheduler.js";
import { registerRoutes } from "./routes/index.js";
import type { SsoRouteOptions } from "./routes/sso.js";

export interface BuildOptions {
  config?: AppConfig;
  services?: Partial<Omit<AppServices, "config">>;
  logger?: boolean;
  /** Start the in-process scheduler (schedules + memory purge). Default: true outside tests. */
  scheduler?: boolean;
  /** Test seams for sign-in (e.g. a mocked LDAP client). */
  sso?: SsoRouteOptions;
}

export const LOG_REDACT = [
  "req.headers.cookie", "req.headers.authorization", "req.headers['x-kz-internal-token']", "req.headers['x-kz-csrf']",
  "req.headers['x-kz-webhook-secret']", "req.headers['x-api-key']", "*.key", "*.gatewayKey", "res.headers['set-cookie']",
  "*.password", "*.passwordHash", "*.token", "*.secret", "*.data", "*.ciphertext", "*.apiKey",
];

export async function buildApp(opts: BuildOptions = {}): Promise<FastifyInstance> {
  const config = opts.config ?? loadConfig();
  const app = Fastify({
    logger: opts.logger === false ? false : {
      level: config.LOG_LEVEL,
      redact: { paths: LOG_REDACT, censor: "[redacted]" },
    },
    trustProxy: config.TRUST_PROXY,
    bodyLimit: 1024 * 1024,
    requestIdHeader: "x-request-id",
    genReqId: () => crypto.randomUUID(),
  });

  const database = opts.services?.database ?? createDatabase(appDatabaseUrl(config), { max: config.DB_POOL_MAX });
  const services: AppServices = {
    config,
    database,
    enqueuer: opts.services?.enqueuer ?? new BullEnqueuer(config.REDIS_URL, config.BULL_PREFIX),
    connectors: opts.services?.connectors ?? new HttpConnectorsClient(config.CONNECTORS_URL, config.KZ_INTERNAL_TOKEN, config.CONNECTORS_TIMEOUT_MS),
    vault: opts.services?.vault ?? new Vault(await createKeyProvider(config, database)),
    pricing: opts.services?.pricing ?? {
      inputUsdPerMTok: config.PRICE_INPUT_USD_PER_MTOK, outputUsdPerMTok: config.PRICE_OUTPUT_USD_PER_MTOK, usdKes: config.USD_KES_RATE,
    },
    embedder: opts.services?.embedder ?? createEmbedder(config),
  };
  app.decorate("kz", services);
  app.decorateRequest("auth", null);
  app.decorateRequest("audit", null);

  await app.register(helmet, {
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: config.API_CORP },
  });
  await app.register(cors, {
    origin: [config.WEB_ORIGIN, ...config.CORS_EXTRA_ORIGINS.split(",").map((o) => o.trim().replace(/\/+$/, "")).filter(Boolean)],
    credentials: true,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    // authorization: the Tier 0 browser device uploads with its device token; exposed header lets it resume an interrupted upload.
    allowedHeaders: ["content-type", "x-kz-csrf", "x-request-id", "x-kz-idempotency-key", "authorization"],
    exposedHeaders: ["x-kz-received"],
    maxAge: 600,
  });
  await app.register(cookie, { secret: config.SESSION_SECRET });
  await app.register(rateLimit, {
    global: true,
    max: config.RATE_LIMIT_MAX,
    timeWindow: "1 minute",
    // Per session when signed in, else per IP.
    keyGenerator: (req) => {
      const s = req.cookies?.[SESSION_COOKIE];
      return s ? `s:${sha256(s).slice(0, 24)}` : `ip:${req.ip}`;
    },
    allowList: (req) => (req.routeOptions.url ?? "").startsWith("/internal/") || req.url === "/healthz" || req.url === "/readyz",
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: 429,
      error: { code: "rate_limited", message: `Too many requests; retry in ${Math.ceil(ctx.ttl / 1000)}s` },
    }),
  });

  // Every /v1 route must declare a permission (or be explicitly public): fail closed at boot.
  app.decorate("routeTable", []);
  app.addHook("onRoute", (route) => {
    const cfg = (route.config ?? {}) as { permission?: string; public?: boolean; action?: string; platformAdmin?: boolean; csrf?: boolean };
    for (const m of Array.isArray(route.method) ? route.method : [route.method]) {
      if (m !== "HEAD" && m !== "OPTIONS") app.routeTable.push({ method: m, url: route.url, permission: cfg.permission, public: cfg.public, platformAdmin: cfg.platformAdmin, csrf: cfg.csrf });
    }
    if (!route.url.startsWith("/v1/")) return;
    if (!cfg.public && !cfg.permission) throw new Error(`Route ${route.method} ${route.url} has no permission`);
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (methods.some((m) => !["GET", "HEAD", "OPTIONS"].includes(m)) && !cfg.action) {
      throw new Error(`Mutating route ${route.method} ${route.url} has no audit action id`);
    }
  });

  // SAML HTTP-POST binding (ACS) sends application/x-www-form-urlencoded.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 512 * 1024 }, (_req, body, done) => {
    try { done(null, Object.fromEntries(new URLSearchParams(body as string))); } catch (e) { done(e as Error, undefined); }
  });

  registerAuthGuard(app);

  // Benefit and financial-value data is owner/admin only (benefits.view). Enforced here for EVERY
  // /v1 JSON response, so no endpoint can leak savings, cost comparisons, spend or billing fields
  // to a manager, member or viewer, whatever its handler returns.
  app.addHook("preSerialization", async (req, _reply, payload) => {
    if (!(req.routeOptions.url ?? "").startsWith("/v1/")) return payload;
    if (!req.auth?.role || can(req.auth.role, "benefits.view")) return payload;
    return stripFinancial(payload);
  });

  // Audit every successful mutating /v1 request.
  app.addHook("onResponse", async (req, reply) => {
    const url = req.routeOptions.url ?? "";
    if (!url.startsWith("/v1/") || ["GET", "HEAD", "OPTIONS"].includes(req.method) || reply.statusCode >= 400) return;
    const cfg = req.routeOptions.config;
    const a = req.audit ?? {};
    if (a.skip) return;
    const orgId = a.orgId !== undefined ? a.orgId : req.auth?.orgId ?? null;
    const params = (req.params ?? {}) as Record<string, string>;
    const row = {
      orgId,
      actorUserId: a.userId !== undefined ? a.userId : req.auth?.userId ?? null,
      actorHireId: a.hireId ?? null,
      action: cfg.action ?? `${req.method} ${url}`,
      targetType: a.targetType ?? url.split("/")[2] ?? null,
      targetId: a.targetId ?? params.id ?? params.userId ?? null,
      ip: req.ip,
      data: { method: req.method, route: url, status: reply.statusCode, requestId: req.id, ...(a.data ?? {}) },
    };
    try {
      if (orgId) await services.database.withOrg(orgId, (tx) => writeAudit(tx, row));
      else await writeAudit(services.database.db, row);
    } catch (err) {
      req.log.error({ err }, "failed to write audit log");
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) } });
    }
    if (err instanceof ZodError) {
      const e = validationError(err);
      return reply.status(400).send({ error: { code: e.code, message: e.message, details: e.details } });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status === 429) return reply.status(429).send({ error: { code: "rate_limited", message: "Too many requests" } });
    if (status >= 400 && status < 500) {
      const code = (err as { code?: string }).code === "FST_ERR_CTP_BODY_TOO_LARGE" ? "payload_too_large"
        : (err as { validation?: unknown }).validation ? "validation_error" : "bad_request";
      return reply.status(status).send({ error: { code, message: err instanceof Error ? err.message : "Bad request" } });
    }
    req.log.error({ err }, "unhandled error");
    return reply.status(500).send({ error: { code: "internal_error", message: "Something went wrong" } });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: "not_found", message: "Route not found" } }));

  await registerRoutes(app, { sso: opts.sso });

  let stopScheduler: (() => Promise<void>) | null = null;
  if (opts.scheduler ?? config.NODE_ENV !== "test") {
    app.addHook("onReady", async () => { stopScheduler = startScheduler(services, app.log); });
  }
  app.addHook("onClose", async () => {
    if (stopScheduler) await stopScheduler();
    if (!opts.services?.enqueuer) await services.enqueuer.close();
    if (!opts.services?.database) await services.database.close();
  });
  return app;
}
