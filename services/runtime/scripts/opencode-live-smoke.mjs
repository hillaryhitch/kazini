#!/usr/bin/env node
/**
 * LIVE smoke test: the real opencode CLI + a real model through YOUR LiteLLM, run the way Kazini runs it (isolated
 * workdir, generated config, loopback tool bridge, egress allow-list proxy, no state left behind). Fails loudly.
 * Use scripts/smoke-litellm.sh. Env: LITELLM_BASE_URL, LITELLM_API_KEY, LITELLM_MODEL (default claude-sonnet-5-5),
 * OPENCODE_BIN (default `opencode`), OPENCODE_VERSION (pin, default 1.19.6), OPENCODE_LITELLM_VIRTUAL_KEYS=1 (mint a per-run key).
 */
import { existsSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildChildEnv, buildOpencodeConfig } from "../dist/opencode/config.js";
import { startToolBridge } from "../dist/opencode/bridge.js";
import { startEgressProxy } from "../dist/opencode/egress.js";
import { parseEventLine } from "../dist/opencode/events.js";
import { mintVirtualKey } from "../dist/opencode/litellm-keys.js";
import { cliVersion, runOpencodeProcess } from "../dist/opencode/process.js";
import { collectOutputs, createWorkdir } from "../dist/opencode/workdir.js";

const need = (k) => { const v = process.env[k]; if (!v) { console.error(`FAIL missing ${k}`); process.exit(2); } return v; };
const base = need("LITELLM_BASE_URL"), key = need("LITELLM_API_KEY");
const model = process.env.LITELLM_MODEL || "claude-sonnet-5-5";
const bin = process.env.OPENCODE_BIN || "opencode";
const pinned = process.env.OPENCODE_VERSION || "1.19.6";
let failed = 0;
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"} ${msg}`); if (!ok) failed++; };

const version = await cliVersion(bin);
check(version === pinned, `CLI version is the pinned ${pinned} (got ${version})`);
const root = mkdtempSync(join(tmpdir(), "kz-live-smoke-"));
const wd = await createWorkdir(root, "livesmoke");
const recalls = [];
const bridge = await startToolBridge([{ name: "recall", description: "Recall what Kazini remembers about the topic.", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }, call: async (a) => { recalls.push(a); return { text: JSON.stringify({ ok: true, memories: [] }) }; } }]);
const host = new URL(base).hostname;
const proxy = await startEgressProxy([host]);

let runKey = key, vk = null;
if (process.env.OPENCODE_LITELLM_VIRTUAL_KEYS === "1") {
  vk = await mintVirtualKey({ baseUrl: base, masterKey: key, model, maxBudgetUsd: 0.5, minutes: 10, alias: `kz-live-smoke-${Date.now()}`, metadata: { purpose: "smoke" } });
  check(!!vk?.key && vk.key !== key, "a per-run virtual key was minted");
  runKey = vk.key;
}
const config = buildOpencodeConfig({ oc: { shellAllow: ["ls", "ls *", "pwd"] }, litellmBaseUrl: base, model, bridgeUrl: bridge.url, bridgeToken: bridge.token, autoApprove: false,
  systemPrompt: "You are a careful test agent. Work only inside the workspace. Save deliverables under ./out." });
const env = buildChildEnv({ oc: { extraEnv: {} }, dirs: wd.dirs, configJson: JSON.stringify(config), litellmKey: runKey, proxyUrl: proxy.url });
env.PATH = `${dirname(process.execPath)}:${env.PATH}`;

const events = [];
const r = await runOpencodeProcess({ bin, cwd: wd.work, env, wallClockMs: 180_000,
  message: "Call the kazini_recall tool once with the query 'smoke test'. Then write a file out/hello.txt containing exactly: kazini-live-ok . Then reply with the single word: done.",
  onLine: (l) => { const e = parseEventLine(l); if (e) events.push(e); }, onStderr: () => {} });
check(r.exitCode === 0, `opencode exited 0 (${r.exitCode}${r.stderrTail ? ", stderr: " + r.stderrTail.slice(0, 200) : ""})`);
const tools = events.filter((e) => e.type === "tool");
check(tools.some((t) => t.tool === "write" && t.status === "completed"), "the model wrote a file with the write tool");
check(recalls.length >= 1, "the model reached the Kazini tool bridge (recall)");
const out = await collectOutputs(wd);
const hello = out.files.find((f) => f.path === "hello.txt");
check(!!hello && hello.content.includes("kazini-live-ok"), "the deliverable out/hello.txt was produced and collected");
check(events.some((e) => e.type === "step_finish" && e.inputTokens > 0), "token usage was reported (this is what is metered to the hire)");
check(proxy.blocked.length === 0, `nothing was blocked by the egress allow-list${proxy.blocked.length ? ": " + proxy.blocked.join(",") : ""}`);
await bridge.stop(); await proxy.stop(); await wd.destroy();
check(!existsSync(wd.root), "the workspace was removed");
if (vk?.revoke) { await vk.revoke(); console.log("info per-run virtual key revoked"); }
check(readdirSync(root).length === 0, "no per-run directories left behind");
rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : "\nlive OpenCode smoke: all checks passed");
process.exit(failed ? 1 : 0);
