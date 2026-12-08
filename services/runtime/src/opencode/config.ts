/**
 * OpenCode configuration and process environment, generated per run (ARCHITECTURE 33).
 *
 * Verified against opencode-ai 1.19.6 (the pinned version): the CLI reads the V1 config schema
 * (`provider`, `permission`, `mcp`). The V2 keys (`providers`, `permissions`) are refused by this
 * version ("V2 permissions are not supported by OpenCode V1"), so they are not used.
 *
 * Nothing secret is written to disk or into the config text: the LiteLLM key is read by OpenCode
 * from the process environment through `{env:LITELLM_API_KEY}`, and the config itself is handed over
 * in OPENCODE_CONFIG_CONTENT (an env var of the child process only).
 */
import type { OpencodeConfig } from "../config.js";

export const PROVIDER_ID = "kazini";
export const MCP_SERVER_ID = "kazini";
/** The tool bridge tools show up in OpenCode as `<server>_<tool>`. */
export const BRIDGE_PREFIX = `${MCP_SERVER_ID}_`;

/** Commands that are never allowed, even for auto-approved hires. */
export const SHELL_DENY = ["sudo *", "su *", "rm -rf /*", "rm -rf ~*", "chmod 777 *", "mkfs*", "dd *", "shutdown*", "reboot*", "curl * | *", "wget * | *", "nc *", "ncat *", "ssh *", "scp *"];

export interface ApprovedGrants {
  /** Exact shell commands a human approved. */
  shell: string[];
  /** Exact URLs a human approved for webfetch. */
  webfetch: string[];
}

export interface BuildConfigInput {
  oc: Pick<OpencodeConfig, "shellAllow">;
  litellmBaseUrl: string;
  model: string;
  contextTokens?: number;
  outputTokens?: number;
  bridgeUrl: string;
  bridgeToken: string;
  /** The hire is auto-approved: shell and web are allowed (still sandboxed, still denylisted). */
  autoApprove: boolean;
  approved?: ApprovedGrants;
  /** System prompt for the run (our prompt; OpenCode's own default is replaced). */
  systemPrompt: string;
}

const norm = (u: string) => u.replace(/\/+$/, "");

/** OpenCode config for one run. Pure: same input, same output; contains no secret. */
export function buildOpencodeConfig(i: BuildConfigInput): Record<string, unknown> {
  const approved = i.approved ?? { shell: [], webfetch: [] };
  const bash: Record<string, string> = { "*": i.autoApprove ? "allow" : "ask" };
  for (const p of i.oc.shellAllow) bash[p] = "allow";
  for (const c of approved.shell) bash[c] = "allow";
  // Deny rules go last so they win ("last matching rule wins").
  for (const p of SHELL_DENY) bash[p] = "deny";
  // webfetch only takes one action for the whole tool (1.19.6 rejects pattern objects). Once a human approved
  // fetching, it is allowed, and the egress proxy restricts it to the hosts that were approved (see runner).
  const webfetch = i.autoApprove || approved.webfetch.length ? "allow" : "ask";
  return {
    $schema: "https://opencode.ai/config.json",
    model: `${PROVIDER_ID}/${i.model}`,
    small_model: `${PROVIDER_ID}/${i.model}`,
    // No sharing, no update checks, no snapshots, no language servers or formatters, no plugins.
    share: "disabled",
    autoupdate: false,
    snapshot: false,
    lsp: false,
    formatter: false,
    plugin: [],
    instructions: [],
    // Compaction and context budgeting stay on our side: OpenCode never summarises or prunes on its own.
    compaction: { auto: false, prune: false },
    permission: {
      read: "allow",
      edit: "allow",
      glob: "allow",
      grep: "allow",
      list: "allow",
      todowrite: "allow",
      bash,
      webfetch,
      websearch: "deny",
      external_directory: "deny",
      doom_loop: "deny",
      task: "deny",
      skill: "deny",
    },
    provider: {
      [PROVIDER_ID]: {
        npm: "@ai-sdk/openai-compatible",
        name: "LiteLLM",
        options: { baseURL: norm(i.litellmBaseUrl), apiKey: "{env:LITELLM_API_KEY}" },
        models: { [i.model]: { name: i.model, limit: { context: i.contextTokens ?? 200_000, output: i.outputTokens ?? 16_000 } } },
      },
    },
    mcp: {
      [MCP_SERVER_ID]: { type: "remote", url: i.bridgeUrl, enabled: true, headers: { Authorization: `Bearer ${i.bridgeToken}` } },
    },
    agent: {
      build: { prompt: i.systemPrompt },
    },
  };
}

export interface ChildEnvInput {
  oc: Pick<OpencodeConfig, "extraEnv">;
  /** Ephemeral directories (all under the per-run work dir). */
  dirs: { home: string; data: string; config: string; cache: string; state: string; tmp: string };
  configJson: string;
  litellmKey: string;
  /** Egress proxy URL, when one is running. */
  proxyUrl?: string;
}

/** The whole environment of the OpenCode process. Nothing is inherited from the runtime's own env. */
export function buildChildEnv(i: ChildEnvInput): Record<string, string> {
  const env: Record<string, string> = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: i.dirs.home,
    TMPDIR: i.dirs.tmp,
    XDG_DATA_HOME: i.dirs.data,
    XDG_CONFIG_HOME: i.dirs.config,
    XDG_CACHE_HOME: i.dirs.cache,
    XDG_STATE_HOME: i.dirs.state,
    LANG: "C.UTF-8",
    CI: "1",
    NO_COLOR: "1",
    LITELLM_API_KEY: i.litellmKey,
    OPENCODE_CONFIG_CONTENT: i.configJson,
    OPENCODE_DB: ":memory:",
    // Our own network, update and persistence policy, enforced again by the config above.
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    OPENCODE_DISABLE_AUTOCOMPACT: "1",
    OPENCODE_DISABLE_PRUNE: "1",
    OPENCODE_DISABLE_TERMINAL_TITLE: "1",
    OPENCODE_PURE: "1",
  };
  if (i.proxyUrl) {
    env.HTTP_PROXY = env.http_proxy = i.proxyUrl;
    env.HTTPS_PROXY = env.https_proxy = i.proxyUrl;
    env.NO_PROXY = env.no_proxy = "127.0.0.1,localhost,::1";
  }
  return { ...env, ...i.oc.extraEnv };
}

/** Ways the generated config must never look: any literal credential. Used by tests and as a runtime assertion. */
export function assertNoSecrets(configJson: string, secrets: string[]): void {
  for (const s of secrets) if (s && s.length >= 8 && configJson.includes(s)) throw new Error("generated OpenCode config contains a secret");
}
