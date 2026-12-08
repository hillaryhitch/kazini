/**
 * Freehand configuration and process environment, generated per run (docs/HANDSFREE.md).
 *
 * Verified against freehand-ai 0.1.3 (commit 1ac2ba45): user `config.json` keys `provider`, `model`, `api_base`,
 * `api_key_env`, `auth`, `reasoning_effort`, `bash_timeout_s`, `compaction`, `shell_environment_policy`, `mcp_servers`
 * and `hooks`. The model service key is read from the process environment under `KZ_HF_LLM_KEY`, never written to a file.
 * The only credential in config.json is the per-run loopback bridge/policy token, which dies with the run.
 */
import type { HandsfreeConfig } from "../config.js";

export const MCP_SERVER_ID = "kazini";
export const KEY_ENV = "KZ_HF_LLM_KEY";
/** How the model reaches a bridge tool: Freehand has one model tool (bash), MCP servers are used through this command. */
export const bridgeCall = (tool: string) => `freehand mcp call ${MCP_SERVER_ID} ${tool} '<json arguments>'`;

export type Provider = "anthropic" | "openai-chat";

export interface BuildConfigInput {
  hf: Pick<HandsfreeConfig, "effort" | "bashTimeoutS" | "compactionTokens">;
  provider: Provider;
  litellmBaseUrl: string;
  model: string;
  bridgeUrl: string;
  bridgeToken: string;
  /** `node <hook> <policy url> <token>`: the pre_bash hook command. */
  hookCommand: string;
  proxyUrl?: string;
}

const strip = (u: string) => u.replace(/\/+$/, "");
/** anthropic: Freehand appends /v1/messages itself; openai-chat: the base includes /v1 (docs/config.md). */
export function apiBase(provider: Provider, litellmBaseUrl: string): string {
  const root = strip(litellmBaseUrl).replace(/\/v1$/, "");
  return provider === "anthropic" ? root : `${root}/v1`;
}

/** config.json for one run. Pure; contains no model key. */
export function buildFreehandConfig(i: BuildConfigInput): Record<string, unknown> {
  return {
    provider: i.provider,
    model: i.model,
    api_base: apiBase(i.provider, i.litellmBaseUrl),
    api_key_env: KEY_ENV,
    auth: "api_key",
    reasoning_effort: i.hf.effort,
    bash_timeout_s: i.hf.bashTimeoutS,
    request_max_retries: 2,
    stream_max_retries: 2,
    unbounded_connection_retries: false,
    session_titles: "off",
    // Fallback compaction: the model may still edit transcript.json inside the run; Freehand summarises only when the
    // context nears its limit (decision recorded in docs/SECURITY-REVIEW.md). Long-term memory is NOT this: it goes through the guard.
    compaction: { enabled: true, threshold_tokens: i.hf.compactionTokens },
    // Only HOME, PATH, LANG, TMPDIR, TERM, USER, TZ and Freehand's own variables reach the model's commands, minus anything named *KEY*/*SECRET*/*TOKEN*.
    shell_environment_policy: {
      inherit: "core",
      ignore_default_excludes: false,
      ...(i.proxyUrl ? { set: { HTTP_PROXY: i.proxyUrl, HTTPS_PROXY: i.proxyUrl, http_proxy: i.proxyUrl, https_proxy: i.proxyUrl, NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1" } } : {}),
    },
    mcp_servers: { [MCP_SERVER_ID]: { url: i.bridgeUrl, headers: { Authorization: `Bearer ${i.bridgeToken}` } } },
    hooks: { pre_bash: [{ command: i.hookCommand, timeout_s: 30 }] },
  };
}

/**
 * $FREEHAND_HOME/AGENTS.md is sent to the model even in an untrusted folder (observed), so Kazini writes its own
 * controlled copy: the agent's instructions, nothing else. It is deleted with the run.
 */
export function buildAgentsMd(systemPrompt: string): string {
  return `${systemPrompt.trim()}\n`;
}

export interface ChildEnvInput {
  hf: Pick<HandsfreeConfig, "extraEnv">;
  home: string;
  tmp: string;
  litellmKey: string;
  proxyUrl?: string;
}

/** The whole environment of the Freehand process. Nothing is inherited from the runtime's own env. */
export function buildChildEnv(i: ChildEnvInput): Record<string, string> {
  const env: Record<string, string> = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: i.home,
    FREEHAND_HOME: i.home,
    TMPDIR: i.tmp,
    LANG: "C.UTF-8",
    NO_COLOR: "1",
    CI: "1",
    [KEY_ENV]: i.litellmKey,
  };
  if (i.proxyUrl) {
    env.HTTP_PROXY = env.http_proxy = i.proxyUrl;
    env.HTTPS_PROXY = env.https_proxy = i.proxyUrl;
    env.NO_PROXY = env.no_proxy = "127.0.0.1,localhost,::1";
  }
  return { ...env, ...i.hf.extraEnv };
}

/** The generated config and AGENTS.md must never contain a credential. Runtime assertion and test helper. */
export function assertNoSecrets(text: string, secrets: string[]): void {
  for (const s of secrets) if (s && s.length >= 8 && text.includes(s)) throw new Error("generated Handsfree config contains a secret");
}
