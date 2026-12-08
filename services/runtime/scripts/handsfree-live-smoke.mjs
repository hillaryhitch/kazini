#!/usr/bin/env node
/**
 * LIVE smoke test: the real Freehand CLI (pinned) + a real model through YOUR LiteLLM, run the way Kazini runs it (isolated workdir
 * and FREEHAND_HOME, generated config, pre_bash hook, loopback tool bridge used with `freehand mcp call`, egress allow-list proxy,
 * no state left behind). Not runnable in the build sandbox (no LiteLLM, no key): it fails loudly. Use scripts/smoke-litellm.sh.
 * Env: LITELLM_BASE_URL, LITELLM_API_KEY, LITELLM_MODEL (default claude-sonnet-5-5), HANDSFREE_BIN (default `freehand`),
 * HANDSFREE_VERSION (pin, default 0.1.3), HANDSFREE_PROVIDER (auto|anthropic|openai-chat, default auto), HANDSFREE_LITELLM_VIRTUAL_KEYS=1.
 */
import { existsSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoSecrets, buildAgentsMd, buildChildEnv, buildFreehandConfig } from "../dist/handsfree/config.js";
import { exportTrace, JournalTail, parseEventLine } from "../dist/handsfree/events.js";
import { startPolicyServer } from "../dist/handsfree/policy-server.js";
import { cliVersion, runFreehandProcess } from "../dist/handsfree/process.js";
import { resolveProvider } from "../dist/handsfree/provider.js";
import { startToolBridge } from "../dist/opencode/bridge.js";
import { startEgressProxy } from "../dist/opencode/egress.js";
import { mintVirtualKey } from "../dist/opencode/litellm-keys.js";
import { collectOutputs, createWorkdir } from "../dist/opencode/workdir.js";

const need = (k) => { const v = process.env[k]; if (!v) { console.error(`FAIL missing ${k}. This script needs a real LiteLLM; it did NOT run.`); process.exit(2); } return v; };
const base = need("LITELLM_BASE_URL"), key = need("LITELLM_API_KEY");
const model = process.env.LITELLM_MODEL || "claude-sonnet-5-5";
const bin = process.env.HANDSFREE_BIN || "freehand";
const pinned = process.env.HANDSFREE_VERSION || "0.1.3";
let failed = 0;
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"} ${msg}`); if (!ok) failed++; };

let version;
try { version = await cliVersion(bin); } catch (e) { console.error(`FAIL cannot start ${bin}: ${e.message}. Install freehand-ai ${pinned} (pinned commit, see docs/HANDSFREE.md) or set HANDSFREE_BIN.`); process.exit(2); }
check(version === pinned, `CLI version is the pinned ${pinned} (got ${version})`);
const provider = await resolveProvider(process.env.HANDSFREE_PROVIDER || "auto", base, key);
console.log(`info provider: ${provider}`);
const root = mkdtempSync(join(tmpdir(), "kz-hf-live-"));
const wd = await createWorkdir(root, "livesmoke", "kz-hf");
const recalls = [];
const bridge = await startToolBridge([{ name: "recall", description: "Recall what Kazini remembers about the topic.", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }, call: async (a) => { recalls.push(a); return { text: "Nothing is remembered yet." }; } }]);
const host = new URL(base).hostname;
const proxy = await startEgressProxy([host]);
const asked = [];
const policy = await startPolicyServer({ ctx: { workdir: wd.work, forbidden: [wd.dirs.home], autoApprove: false, shellAllow: ["ls", "ls *", "pwd", "cat *", "echo *", "tee *", "mkdir *"], approvedShell: [], allowedHosts: [host], approvedHosts: [] }, onVerdict: async (c, v) => { asked.push(`${v.action}: ${c.slice(0, 80)}`); } });

let runKey = key, vk = null;
if (process.env.HANDSFREE_LITELLM_VIRTUAL_KEYS === "1") {
  vk = await mintVirtualKey({ baseUrl: base, masterKey: key, model, maxBudgetUsd: 0.5, minutes: 10, alias: `kz-hf-live-smoke-${Date.now()}`, metadata: { purpose: "smoke" } });
  check(!!vk?.key && vk.key !== key, "a per-run virtual key was minted");
  runKey = vk.key;
}
const hook = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/handsfree-hook.mjs");
const hf = { effort: "low", bashTimeoutS: 60, compactionTokens: 60000 };
const config = buildFreehandConfig({ hf, provider, litellmBaseUrl: base, model, bridgeUrl: bridge.url, bridgeToken: bridge.token, hookCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)} ${policy.url} ${policy.token}`, proxyUrl: proxy.url });
const agents = buildAgentsMd("You are a careful test agent. Work only inside the workspace. Save deliverables under ./out. Your only tool is bash. Reach Kazini with: freehand mcp call kazini <tool> '<json>'.");
assertNoSecrets(JSON.stringify(config) + agents, [key, runKey]);
await writeFile(join(wd.dirs.home, "config.json"), JSON.stringify(config), { mode: 0o600 });
await writeFile(join(wd.dirs.home, "AGENTS.md"), agents, { mode: 0o600 });
const env = buildChildEnv({ hf: { extraEnv: {} }, home: wd.dirs.home, tmp: wd.dirs.tmp, litellmKey: runKey, proxyUrl: proxy.url });
env.PATH = `${dirname(process.execPath)}:${dirname(bin) !== "." ? dirname(bin) + ":" : ""}${env.PATH}`;

const events = [];
let sessionPath = "", tokens = 0;
let tail = null;
const r = await runFreehandProcess({ bin, cwd: wd.work, env, wallClockMs: 240_000,
  message: "Run `freehand mcp call kazini recall '{\"query\":\"smoke test\"}'` once. Then write a file out/hello.txt containing exactly: kazini-live-ok (use echo and a redirect). Then reply with the single word: done.",
  onLine: (l) => { const e = parseEventLine(l); if (!e) return; events.push(e); if (e.type === "session" && !tail) { sessionPath = e.path; tail = new JournalTail(`${e.path}/log/journal.jsonl`, (c) => { tokens += c.inputTokens; }); tail.start(); } },
  onStderr: () => {} });
if (tail) await tail.stop();
const result = events.find((e) => e.type === "result");
check(r.exitCode === 0 && result?.status === "done", `freehand finished (exit ${r.exitCode}, status ${result?.status}${r.stderrTail ? ", stderr: " + r.stderrTail.slice(0, 200) : ""}${result?.status === "error" ? ", " + result.summary.slice(0, 200) : ""})`);
check(events.some((e) => e.type === "tool_start" && /echo|tee/.test(String(e.args.command ?? ""))), "the model wrote a file with bash");
check(recalls.length >= 1, "the model reached the Kazini tool bridge (recall) with `freehand mcp call`");
check(asked.some((a) => a.startsWith("allow")), "the pre_bash hook asked Kazini policy and allowed the safe commands");
const out = await collectOutputs(wd);
const hello = out.files.find((f) => f.path === "hello.txt");
check(!!hello && hello.content.includes("kazini-live-ok"), "the deliverable out/hello.txt was produced and collected");
check(tokens > 0 && (result?.usage?.inputTokens ?? 0) > 0, `token usage was reported by the session journal (${tokens} input tokens; this is what is metered to the hire)`);
const trace = await exportTrace(wd.dirs.home);
check(trace.requests > 0, `the call trace was exported (${trace.requests} requests) before deletion`);
check(proxy.blocked.length === 0, `nothing was blocked by the egress allow-list${proxy.blocked.length ? ": " + proxy.blocked.join(",") : ""}`);
await policy.stop(); await bridge.stop(); await proxy.stop(); await wd.destroy();
check(!existsSync(wd.root), "the workspace and FREEHAND_HOME were removed");
if (vk?.revoke) { await vk.revoke(); console.log("info per-run virtual key revoked"); }
check(readdirSync(root).length === 0, "no per-run directories left behind");
rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : "\nlive Handsfree smoke: all checks passed");
process.exit(failed ? 1 : 0);
