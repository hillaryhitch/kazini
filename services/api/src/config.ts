import { config as loadDotenv } from "dotenv";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { loadProviders, type Provider } from "./lib/sso/config.js";

// Load the repo-root .env (dev). Real environment variables always win.
const here = dirname(fileURLToPath(import.meta.url));
for (const candidate of [resolve(here, "../../../.env"), resolve(process.cwd(), ".env")]) {
  if (existsSync(candidate)) {
    loadDotenv({ path: candidate, override: false });
    break;
  }
}

const bool = (d: boolean) =>
  z.preprocess((v) => (v === undefined || v === "" ? d : ["1", "true", "yes", "on"].includes(String(v).toLowerCase())), z.boolean());
const optStr = z.preprocess((v) => (v === "" ? undefined : v), z.string().optional());

const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z.string().default("info"),
  DATABASE_URL: z.string().min(1),
  /** Optional explicit app (non-owner) connection string. Defaults to DATABASE_URL with user kazini_app. */
  DATABASE_APP_URL: optStr,
  KZ_APP_DB_USER: z.string().default("kazini_app"),
  KZ_APP_DB_PASSWORD: optStr,
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  BULL_PREFIX: z.string().default("bull"),
  /** Local key provider (dev). With KEY_PROVIDER=kms it is only the legacy key that decrypts pre-migration rows. */
  KZ_ENCRYPTION_KEY: optStr,
  /** local: one env key. kms: per-org data keys wrapped by an AWS KMS key (envelope encryption). */
  KEY_PROVIDER: z.enum(["local", "kms"]).default("local"),
  KMS_KEY_ID: optStr,
  AWS_REGION: optStr,
  /** Custom KMS endpoint (LocalStack / VPC endpoint). */
  KMS_ENDPOINT: optStr,
  /** How long an unwrapped org data key may stay in process memory. */
  KMS_DATA_KEY_CACHE_SECONDS: z.coerce.number().int().min(0).max(3600).default(300),
  KZ_INTERNAL_TOKEN: z.string().min(32, "KZ_INTERNAL_TOKEN must be at least 32 chars"),
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 chars"),
  WEB_ORIGIN: z.string().default("http://localhost:3000"),
  /** Extra browser origins allowed to call the API with CORS (comma separated), for example a second web host. The Tier 0 browser device and the API can sit on different (sub)domains: list the web origin in WEB_ORIGIN on the API, and point DEVICE_PUBLIC_URL at the API. */
  CORS_EXTRA_ORIGINS: z.string().default(""),
  /** Cross-Origin-Resource-Policy sent by the API. "same-site" (default) also covers sibling subdomains; use "cross-origin" only if no-cors embedding from another site is needed. CORS-mode fetches (what Desktop Link uses) are not affected by it. */
  API_CORP: z.enum(["same-site", "same-origin", "cross-origin"]).default("same-site"),
  API_URL: z.string().default("http://localhost:4000"),
  CONNECTORS_URL: z.string().default("http://localhost:4200"),
  CONNECTORS_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
  LITELLM_MODEL: z.string().default("claude-sonnet-5-5"),
  /** Mirrors the runtime switches so the UI can say when a harness will fall back (HANDSFREE_ENABLED=0 -> OpenCode, OPENCODE_ENABLED=0 -> native loop). */
  OPENCODE_ENABLED: bool(true),
  HANDSFREE_ENABLED: bool(true),
  /** Default list of models recommended for Handsfree until an admin sets one (Settings, Agents). Comma separated. */
  STRONG_MODELS: z.string().default("claude-opus-5-5,claude-sonnet-5-5,gpt-6-sol"),
  LITELLM_BASE_URL: optStr,
  LITELLM_API_KEY: optStr,
  LITELLM_EMBEDDING_MODEL: z.string().default("text-embedding-3-small"),
  KZ_FAKE_LLM: bool(false),
  MEMORY_EMBED_DIM: z.coerce.number().int().refine((n) => n === 1024, "MEMORY_EMBED_DIM must be 1024 (vector column size)").default(1024),
  MEMORY_TOP_K: z.coerce.number().int().min(1).max(50).default(8),
  MEMORY_DEDUPE_THRESHOLD: z.coerce.number().min(0.5).max(1).default(0.92),
  /** Similar-but-contradictory band: cosine >= this AND contradiction heuristic -> supersede. */
  MEMORY_SUPERSEDE_THRESHOLD: z.coerce.number().min(0.3).max(1).default(0.75),
  MEMORY_RECENCY_HALF_LIFE_DAYS: z.coerce.number().positive().default(30),
  MEMORY_SHORT_TERM_TTL_DAYS: z.coerce.number().int().positive().default(30),
  MEMORY_PURGE_ENABLED: bool(true),
  PRICE_INPUT_USD_PER_MTOK: z.coerce.number().default(2),
  PRICE_OUTPUT_USD_PER_MTOK: z.coerce.number().default(10),
  USD_KES_RATE: z.coerce.number().default(129),
  HUMAN_HOURLY_RATE_KES: z.coerce.number().positive().default(1500),
  /** How many human hours one active agent hour is estimated to replace (for "hours saved"). */
  HUMAN_EFFORT_MULTIPLIER: z.coerce.number().positive().default(6),
  SESSION_IDLE_HOURS: z.coerce.number().positive().default(12),
  SESSION_ABSOLUTE_DAYS: z.coerce.number().positive().default(7),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(600),
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(5),
  OIDC_ISSUER: optStr,
  OIDC_CLIENT_ID: optStr,
  OIDC_CLIENT_SECRET: optStr,
  OIDC_REDIRECT_URI: optStr,
  /** Legacy single-provider extras: comma-separated email domains and the org slug to JIT into. */
  OIDC_DOMAINS: optStr,
  OIDC_ORG: optStr,
  /** JSON array of sign-in providers (oidc | entra | saml | ldap), see ARCHITECTURE §16 and README. */
  SSO_PROVIDERS: optStr,
  /** Path to a file holding the SSO_PROVIDERS JSON (e.g. a mounted secret). Wins over SSO_PROVIDERS. */
  SSO_PROVIDERS_FILE: optStr,
  /** Public base the IdP redirects/posts to. Default: WEB_ORIGIN + "/api" (the web's same-origin proxy). */
  SSO_CALLBACK_BASE_URL: optStr,
  /** Per-IP limit per minute for SSO start/callback/ACS and home-realm discovery. */
  GATEWAY_PUBLIC_URL: optStr,
  /** Public base URL of the api (https://...) used in pairing links and the device wss URL; default: derived from the request host. */
  DEVICE_PUBLIC_URL: optStr,
  /** Pairing-code redemptions per minute per client IP (the code is also single use and expires in 15 minutes). */
  /** Optional: every Desktop Link notification is also POSTed here as JSON (userId, kind, title, body, link; never file contents) so email or push can be wired without code changes. */
  NOTIFY_WEBHOOK_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  DEVICE_PAIR_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  /** Minutes a question to the person (open a folder, copy a file off the computer) stays open. A run waiting on it is paused and costs nothing. */
  DEVICE_PROMPT_TTL_MINUTES: z.coerce.number().int().min(1).max(7 * 24 * 60).default(60),
  /** E-mail alerts. SMTP_URL (smtp://user:pass@host:587 or smtps://...) or SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS. Unset: e-mail alerts are off. */
  SMTP_URL: optStr,
  SMTP_HOST: optStr,
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: optStr,
  SMTP_PASS: optStr,
  SMTP_SECURE: bool(false),
  SMTP_FROM: z.string().default("Kazini <no-reply@kazini.local>"),
  /** Web push (VAPID). Generate with `npx web-push generate-vapid-keys`. Unset: push alerts are off. */
  VAPID_PUBLIC_KEY: optStr,
  VAPID_PRIVATE_KEY: optStr,
  VAPID_SUBJECT: z.string().default("mailto:admin@kazini.local"),
  /** Alert rate limits per user per hour, so a runaway agent cannot flood anyone. In-app alerts are not limited. */
  NOTIFY_EMAIL_PER_HOUR: z.coerce.number().int().positive().default(20),
  NOTIFY_PUSH_PER_HOUR: z.coerce.number().int().positive().default(60),
  /** Default transfer limits for Desktop Link sync, per device and per organisation (0 = unlimited). An org policy value above 0 overrides these. */
  DEVICE_UPLOAD_KBPS: z.coerce.number().int().min(0).default(0),
  DEVICE_DOWNLOAD_KBPS: z.coerce.number().int().min(0).default(0),
  ORG_UPLOAD_KBPS: z.coerce.number().int().min(0).default(0),
  ORG_DOWNLOAD_KBPS: z.coerce.number().int().min(0).default(0),
  DEVICE_DAILY_UPLOAD_MB: z.coerce.number().min(0).default(0),
  DEVICE_DAILY_DOWNLOAD_MB: z.coerce.number().min(0).default(0),
  ORG_DAILY_UPLOAD_MB: z.coerce.number().min(0).default(0),
  ORG_DAILY_DOWNLOAD_MB: z.coerce.number().min(0).default(0),
  /** Seed for the server Ed25519 key that signs device commands. Default: derived from SESSION_SECRET. Rotating it re-pairs nothing but devices pin the old key until re-paired. */
  DEVICE_SIGNING_SEED: optStr,
  GATEWAY_TIMEOUT_MS: z.coerce.number().int().min(1000).default(300_000),
  SSO_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
  /** Dev/test only: allow ldap:// (no TLS). Refused in production. */
  LDAP_ALLOW_INSECURE: bool(false),
  /** Dev/test only: allow an http:// OIDC issuer. Refused in production. */
  OIDC_ALLOW_INSECURE: bool(false),
  /** Allow local password sign-in at all (break-glass admins still work when false). */
  LOCAL_LOGIN_ENABLED: bool(true),
  SCHEDULER_ENABLED: bool(true),
  SEED_OWNER_PASSWORD: optStr,
  TRUST_PROXY: bool(false),
});
export type AppConfig = z.infer<typeof Env> & { isProd: boolean; oidcEnabled: boolean; realEmbeddings: boolean; ssoProviders: Provider[] };

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${msg}`);
  }
  const c = parsed.data;
  if (c.NODE_ENV === "production" && (c.LDAP_ALLOW_INSECURE || c.OIDC_ALLOW_INSECURE)) {
    throw new Error("Invalid configuration: LDAP_ALLOW_INSECURE / OIDC_ALLOW_INSECURE are not allowed in production");
  }
  if (c.KEY_PROVIDER === "local" && !c.KZ_ENCRYPTION_KEY) throw new Error("Invalid configuration: KZ_ENCRYPTION_KEY is required when KEY_PROVIDER=local");
  if (c.KEY_PROVIDER === "kms" && (!c.KMS_KEY_ID || !c.AWS_REGION)) throw new Error("Invalid configuration: KEY_PROVIDER=kms requires KMS_KEY_ID and AWS_REGION");
  const ssoProviders = loadProviders(c, env);
  return {
    ...c,
    ssoProviders,
    isProd: c.NODE_ENV === "production",
    oidcEnabled: ssoProviders.some((p) => p.type === "oidc" || p.type === "entra"),
    realEmbeddings: Boolean(c.LITELLM_BASE_URL) && !c.KZ_FAKE_LLM,
  };
}

/** Connection string for the non-superuser app role (RLS enforced). */
export function appDatabaseUrl(c: Pick<AppConfig, "DATABASE_URL" | "DATABASE_APP_URL" | "KZ_APP_DB_USER" | "KZ_APP_DB_PASSWORD">): string {
  if (c.DATABASE_APP_URL) return c.DATABASE_APP_URL;
  const u = new URL(c.DATABASE_URL);
  u.username = c.KZ_APP_DB_USER;
  u.password = c.KZ_APP_DB_PASSWORD ? encodeURIComponent(c.KZ_APP_DB_PASSWORD) : "";
  return u.toString();
}
