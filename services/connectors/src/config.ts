/**
 * Service configuration, read once from the environment.
 * Everything security relevant has a secure default.
 */
export interface Config {
  port: number;
  host: string;
  internalToken: string;
  /** Hostnames (exact or "*.suffix") and IPs/CIDRs that may resolve to private ranges. */
  allowPrivateHosts: string[];
  httpTimeoutMs: number;
  maxResponseBytes: number;
  actionTimeoutMs: number;
  /** Max serialized size of an action output returned to callers. */
  maxOutputBytes: number;
  httpRetries: number;
  mpesaEnv: "sandbox" | "production";
  webSearchApiKey: string | undefined;
  webSearchProvider: "brave" | "tavily";
  litellmBaseUrl: string | undefined;
  litellmApiKey: string | undefined;
  litellmModel: string;
  fakeLlm: boolean;
  logLevel: string;
  bodyLimitBytes: number;
}

function int(v: string | undefined, def: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (v === undefined || v.trim() === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function str(v: string | undefined): string | undefined {
  const t = v?.trim();
  return t ? t : undefined;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const litellmBaseUrl = str(env.LITELLM_BASE_URL);
  const provider = (str(env.WEB_SEARCH_PROVIDER) ?? "brave").toLowerCase();
  return {
    port: int(env.PORT, 4200, 1, 65535),
    host: str(env.HOST) ?? "0.0.0.0",
    internalToken: env.KZ_INTERNAL_TOKEN ?? "",
    allowPrivateHosts: (env.CONNECTOR_ALLOW_PRIVATE_HOSTS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    httpTimeoutMs: int(env.CONNECTOR_HTTP_TIMEOUT_MS, 30_000, 100, 300_000),
    maxResponseBytes: int(env.CONNECTOR_MAX_RESPONSE_BYTES, 5 * 1024 * 1024, 1024, 100 * 1024 * 1024),
    actionTimeoutMs: int(env.CONNECTOR_ACTION_TIMEOUT_MS, 120_000, 1_000, 900_000),
    maxOutputBytes: int(env.CONNECTOR_MAX_OUTPUT_BYTES, 2 * 1024 * 1024, 1024, 50 * 1024 * 1024),
    httpRetries: int(env.CONNECTOR_HTTP_RETRIES, 2, 0, 5),
    mpesaEnv: str(env.MPESA_ENV)?.toLowerCase() === "production" ? "production" : "sandbox",
    webSearchApiKey: str(env.WEB_SEARCH_API_KEY),
    webSearchProvider: provider === "tavily" ? "tavily" : "brave",
    litellmBaseUrl,
    litellmApiKey: str(env.LITELLM_API_KEY),
    litellmModel: str(env.LITELLM_MODEL) ?? "claude-sonnet-5-5",
    fakeLlm: env.KZ_FAKE_LLM === "1" || !litellmBaseUrl,
    logLevel: str(env.LOG_LEVEL) ?? "info",
    bodyLimitBytes: int(env.CONNECTOR_BODY_LIMIT_BYTES, 12 * 1024 * 1024, 1024, 100 * 1024 * 1024),
  };
}
