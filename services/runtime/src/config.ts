/**
 * Runtime configuration, read once from the environment.
 * The worker entry point loads the repo-root .env (via dotenv) before calling loadConfig().
 */
import { tmpdir } from "node:os";
import { pricingFromEnv, type PricingConfig } from "@kazini/shared";

export interface RuntimeConfig {
  port: number;
  redisUrl: string;
  apiUrl: string;
  connectorsUrl: string;
  internalToken: string;
  litellm: { baseUrl: string; apiKey: string; model: string; timeoutMs: number; maxRetries: number };
  fakeLlm: boolean;
  fakeLlmLatencyMs: number;
  agentMaxSteps: number;
  divisionParallelism: number;
  divisionMaxReviewRounds: number;
  childRunTimeoutMs: number;
  childRunPollMs: number;
  concurrency: { agent: number; division: number; workflow: number };
  workflow: { maxInProcessWaitMs: number; maxNodeExecutions: number; maxLoopItems: number };
  pricing: PricingConfig;
  logLevel: string;
  trail: { retries: number; retryBaseMs: number; retryCapMs: number };
  opencode: OpencodeConfig;
  handsfree: HandsfreeConfig;
}

/** OpenCode harness settings (ARCHITECTURE 33). Nothing secret lives here except the LiteLLM key, which is passed by env at run time. */
export interface OpencodeConfig {
  enabled: boolean;
  /** Executable. Empty = `opencode` on PATH (or the bundled scripted stand-in when KZ_FAKE_LLM=1). */
  bin: string;
  /** Pinned CLI version the image installs; a different `--version` is refused. */
  version: string;
  /** Hard wall-clock cap per run, minutes (a node/task `maxMinutes` can only lower it). */
  maxMinutes: number;
  /** Extra hosts the sandboxed process may reach through the egress proxy (LiteLLM's host is always allowed). */
  allowedHosts: string[];
  /** Forward proxy the egress allow-list proxy chains through (hard network enforcement; docs/NETWORK-POLICY.md). */
  upstreamProxy: string;
  /** Shell commands that never need approval (OpenCode permission patterns). */
  shellAllow: string[];
  workRoot: string;
  /** Mint a LiteLLM virtual key (with budget and expiry) per run instead of handing the process LITELLM_API_KEY. */
  virtualKeys: boolean;
  /** Spawn as this uid/gid when the runtime runs as root. */
  runAsUid?: number;
  runAsGid?: number;
  /** Test hook: extra env passed through to the child. Never set in production. */
  extraEnv: Record<string, string>;
}

/** Handsfree (Freehand) harness settings (docs/HANDSFREE.md). Nothing secret lives here; the LiteLLM key is passed by env at run time. */
export interface HandsfreeConfig {
  enabled: boolean;
  /** Executable. Empty = `freehand` on PATH (or the bundled scripted stand-in when KZ_FAKE_LLM=1). */
  bin: string;
  /** Pinned `freehand --version`; a different version is refused. The image installs the pinned commit (HANDSFREE_COMMIT). */
  version: string;
  commit: string;
  /** Hard wall-clock cap per run, minutes (a task's maxMinutes can only lower it). */
  maxMinutes: number;
  /** Cap on model calls per run. Freehand cannot set this for a headless run, so Kazini counts and kills. */
  maxTurns: number;
  /** auto = probe LiteLLM for the Messages API once per process, else openai-chat. */
  provider: "auto" | "anthropic" | "openai-chat";
  effort: string;
  bashTimeoutS: number;
  /** Context size at which Freehand's fallback compaction summarises older messages. */
  compactionTokens: number;
  allowedHosts: string[];
  upstreamProxy: string;
  shellAllow: string[];
  workRoot: string;
  /** Mint a LiteLLM virtual key (budget + expiry) per run. On by default: Freehand has no cost cap of its own. */
  virtualKeys: boolean;
  /** Share of the run's budget after which the prompt tells the agent to wrap up (the hard cap is the key). */
  softBudgetPct: number;
  runAsUid?: number;
  runAsGid?: number;
  /** Test hook: extra env passed through to the child. Never set in production. */
  extraEnv: Record<string, string>;
}

function int(v: string | undefined, def: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (v === undefined || v.trim() === "") return def;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

export function loadConfig(env: Record<string, string | undefined> = process.env): RuntimeConfig {
  const baseUrl = (env.LITELLM_BASE_URL ?? "").trim();
  const fakeFlag = (env.KZ_FAKE_LLM ?? "").trim();
  return {
    port: int(env.PORT ?? env.RUNTIME_PORT, 4100, 1, 65535),
    redisUrl: env.REDIS_URL || "redis://localhost:6390",
    apiUrl: (env.API_URL || "http://localhost:4000").replace(/\/+$/, ""),
    connectorsUrl: (env.CONNECTORS_URL || "http://localhost:4200").replace(/\/+$/, ""),
    internalToken: env.KZ_INTERNAL_TOKEN ?? "",
    litellm: {
      baseUrl,
      apiKey: env.LITELLM_API_KEY ?? "",
      model: env.LITELLM_MODEL || "claude-sonnet-5-5",
      timeoutMs: int(env.LITELLM_TIMEOUT_MS, 120_000, 1_000),
      maxRetries: int(env.LITELLM_MAX_RETRIES, 3, 0, 10),
    },
    fakeLlm: fakeFlag === "1" || fakeFlag.toLowerCase() === "true" || baseUrl === "",
    fakeLlmLatencyMs: int(env.KZ_FAKE_LLM_LATENCY_MS, 250, 0, 60_000),
    agentMaxSteps: int(env.AGENT_MAX_STEPS, 24, 1, 200),
    divisionParallelism: int(env.DIVISION_PARALLELISM, 3, 1, 32),
    divisionMaxReviewRounds: int(env.DIVISION_MAX_REVIEW_ROUNDS, 2, 0, 10),
    childRunTimeoutMs: int(env.CHILD_RUN_TIMEOUT_MS, 60 * 60_000, 1_000),
    childRunPollMs: int(env.CHILD_RUN_POLL_MS, 1_000, 10, 60_000),
    concurrency: {
      agent: int(env.AGENT_TASK_CONCURRENCY, 4, 1, 256),
      division: int(env.DIVISION_RUN_CONCURRENCY, 2, 1, 64),
      workflow: int(env.WORKFLOW_RUN_CONCURRENCY, 4, 1, 256),
    },
    workflow: {
      maxInProcessWaitMs: int(env.WORKFLOW_MAX_INPROCESS_WAIT_MS, 10 * 60_000, 0),
      maxNodeExecutions: int(env.WORKFLOW_MAX_NODE_EXECUTIONS, 10_000, 1),
      maxLoopItems: int(env.WORKFLOW_MAX_LOOP_ITEMS, 1_000, 1),
    },
    pricing: pricingFromEnv(env),
    logLevel: env.LOG_LEVEL || "info",
    trail: {
      retries: int(env.TRAIL_RETRIES, 6, 0, 20),
      retryBaseMs: int(env.TRAIL_RETRY_BASE_MS, 500, 1, 60_000),
      retryCapMs: int(env.TRAIL_RETRY_CAP_MS, 8_000, 1, 300_000),
    },
    opencode: {
      enabled: (env.OPENCODE_ENABLED ?? "1").trim() !== "0" && (env.OPENCODE_ENABLED ?? "1").trim().toLowerCase() !== "false",
      bin: (env.OPENCODE_BIN ?? "").trim(),
      version: (env.OPENCODE_VERSION ?? "1.19.6").trim(),
      maxMinutes: int(env.OPENCODE_MAX_MINUTES, 20, 1, 240),
      upstreamProxy: (env.OPENCODE_UPSTREAM_PROXY ?? "").trim(),
      allowedHosts: (env.OPENCODE_ALLOWED_HOSTS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
      shellAllow: (env.OPENCODE_SHELL_ALLOW ?? "ls,ls *,pwd,cat *,head *,tail *,wc *,grep *,find *,sort *,uniq *,diff *,echo *,git status,git diff*,git log*").split(",").map((s) => s.trim()).filter(Boolean),
      workRoot: (env.OPENCODE_WORK_ROOT ?? "").trim() || tmpdir(),
      virtualKeys: ["1", "true"].includes((env.OPENCODE_LITELLM_VIRTUAL_KEYS ?? "").trim().toLowerCase()),
      ...(env.OPENCODE_RUN_AS_UID ? { runAsUid: int(env.OPENCODE_RUN_AS_UID, 0) } : {}),
      ...(env.OPENCODE_RUN_AS_GID ? { runAsGid: int(env.OPENCODE_RUN_AS_GID, 0) } : {}),
      extraEnv: {},
    },
    handsfree: {
      enabled: (env.HANDSFREE_ENABLED ?? "1").trim() !== "0" && (env.HANDSFREE_ENABLED ?? "1").trim().toLowerCase() !== "false",
      bin: (env.HANDSFREE_BIN ?? "").trim(),
      version: (env.HANDSFREE_VERSION ?? "0.1.3").trim(),
      commit: (env.HANDSFREE_COMMIT ?? "1ac2ba45d915e765b5ad701dcc50dddd1ba31b7d").trim(),
      maxMinutes: int(env.HANDSFREE_MAX_MINUTES, 20, 1, 240),
      maxTurns: int(env.HANDSFREE_MAX_TURNS, 40, 1, 500),
      provider: ((v) => (v === "anthropic" || v === "openai-chat" ? v : "auto") as "auto" | "anthropic" | "openai-chat")((env.HANDSFREE_PROVIDER ?? "auto").trim().toLowerCase()),
      effort: (env.HANDSFREE_EFFORT ?? "medium").trim(),
      bashTimeoutS: int(env.HANDSFREE_BASH_TIMEOUT_S, 120, 5, 1800),
      compactionTokens: int(env.HANDSFREE_COMPACTION_TOKENS, 60000, 4000, 1000000),
      upstreamProxy: (env.HANDSFREE_UPSTREAM_PROXY ?? "").trim(),
      allowedHosts: (env.HANDSFREE_ALLOWED_HOSTS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
      shellAllow: (env.HANDSFREE_SHELL_ALLOW ?? "ls,ls *,pwd,cat *,head *,tail *,wc *,grep *,find *,sort *,uniq *,diff *,echo *,git status,git diff*,git log*,mkdir *,touch *,cp *,mv *,tee *,printf *,date,sed *,awk *").split(",").map((s) => s.trim()).filter(Boolean),
      workRoot: (env.HANDSFREE_WORK_ROOT ?? "").trim() || tmpdir(),
      virtualKeys: !["0", "false"].includes((env.HANDSFREE_LITELLM_VIRTUAL_KEYS ?? "1").trim().toLowerCase()),
      softBudgetPct: int(env.HANDSFREE_SOFT_BUDGET_PCT, 80, 10, 100),
      ...(env.HANDSFREE_RUN_AS_UID ? { runAsUid: int(env.HANDSFREE_RUN_AS_UID, 0) } : {}),
      ...(env.HANDSFREE_RUN_AS_GID ? { runAsGid: int(env.HANDSFREE_RUN_AS_GID, 0) } : {}),
      extraEnv: {},
    },
  };
}
