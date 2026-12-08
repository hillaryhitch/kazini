#!/usr/bin/env node
/**
 * Runs the REAL opencode CLI (OPENCODE_BIN, default `opencode`) through Kazini's own config generation, sandbox,
 * tool bridge and event parser, against a local OpenAI-compatible stand-in for LiteLLM. Proves the generated config
 * is accepted by the pinned CLI, that permissions behave as designed, that the bridge is reachable and that nothing
 * is left behind. It does not test a real model. Build first: pnpm --filter @kazini/runtime build.
 *   OPENCODE_BIN=/path/to/opencode node services/runtime/scripts/opencode-real-smoke.mjs
 */
import http from "node:http";
import { existsSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirname } from "node:path";
import { buildChildEnv, buildOpencodeConfig } from "../dist/opencode/config.js";
import { startToolBridge } from "../dist/opencode/bridge.js";
import { startEgressProxy } from "../dist/opencode/egress.js";
import { parseEventLine, parseAskStderr } from "../dist/opencode/events.js";
import { cliVersion, runOpencodeProcess } from "../dist/opencode/process.js";
import { collectOutputs, createWorkdir } from "../dist/opencode/workdir.js";

const bin = process.env.OPENCODE_BIN || "opencode";
const pinned = process.env.OPENCODE_VERSION || "1.19.6";
const root = mkdtempSync(join(tmpdir(), "kz-real-smoke-"));
let failed = 0;
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"} ${msg}`); if (!ok) failed++; };

// ---- OpenAI-compatible stand-in: plays a scripted list of tool calls, one per model turn
let script = [];
let seenAuth = new Set();
const llm = http.createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c));
  req.on("end", () => {
    seenAuth.add(req.headers.authorization);
    const j = JSON.parse(body || "{}");
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    const base = { id: "c1", object: "chat.completion.chunk", created: 1, model: j.model };
    const step = (j.messages || []).filter((m) => m.role === "tool").length;
    const turn = !(j.tools || []).length ? { text: "Title" } : script[Math.min(step, script.length - 1)];
    if (turn.tool) {
      send({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_" + step, type: "function", function: { name: turn.tool, arguments: JSON.stringify(turn.args) } }] }, finish_reason: null }] });
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
    } else {
      send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: turn.text }, finish_reason: null }] });
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 150, completion_tokens: 10, total_tokens: 160 } });
    }
    res.write("data: [DONE]\n\n"); res.end();
  });
});
await new Promise((r) => llm.listen(0, "127.0.0.1", r));
const llmUrl = `http://127.0.0.1:${llm.address().port}/v1`;

const version = await cliVersion(bin);
check(version === pinned, `CLI version is the pinned ${pinned} (got ${version})`);

async function oneRun(name, steps, { autoApprove = false, approved } = {}) {
  script = steps;
  const wd = await createWorkdir(root, name.padEnd(8, "x"));
  const calls = [];
  const bridge = await startToolBridge([{ name: "recall", description: "recall memory", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }, call: async (a) => { calls.push(a); return { text: JSON.stringify({ ok: true, results: ["Invoices use semicolons"] }) }; } }]);
  const proxy = await startEgressProxy([]);
  const config = buildOpencodeConfig({ oc: { shellAllow: ["ls", "ls *", "pwd"] }, litellmBaseUrl: llmUrl, model: "claude-sonnet-5-5", bridgeUrl: bridge.url, bridgeToken: bridge.token, autoApprove, approved, systemPrompt: "You are a test agent." });
  const env = buildChildEnv({ oc: { extraEnv: {} }, dirs: wd.dirs, configJson: JSON.stringify(config), litellmKey: "sk-virtual-smoke-1", proxyUrl: proxy.url });
  env.PATH = `${dirname(process.execPath)}:${env.PATH}`;
  const events = []; const asks = [];
  const r = await runOpencodeProcess({ bin, cwd: wd.work, env, message: "do the task", wallClockMs: 60_000, onLine: (l) => { const e = parseEventLine(l); if (e) events.push(e); }, onStderr: (c) => asks.push(...parseAskStderr(c)) });
  const out = await collectOutputs(wd);
  await bridge.stop(); await proxy.stop();
  const left = { env: wd.dirs.home };
  await wd.destroy();
  return { r, events, asks, out, calls, gone: !existsSync(wd.root), left };
}

// Run A: write a deliverable, use the bridge, run an allow-listed command, answer.
const A = await oneRun("runA", [
  { tool: "write", args: { filePath: "out/hello.md", content: "# Hello\n" } },
  { tool: "kazini_recall", args: { query: "invoice format" } },
  { tool: "bash", args: { command: "ls", description: "list" } },
  { text: "All done." },
]);
const tools = A.events.filter((e) => e.type === "tool");
check(A.r.exitCode === 0, `run A exits 0 (${A.r.exitCode}${A.r.stderrTail ? ", stderr: " + A.r.stderrTail.slice(0, 120) : ""})`);
check(tools.map((t) => `${t.tool}:${t.status}`).join(",") === "write:completed,kazini_recall:completed,bash:completed", `tool events parsed: ${tools.map((t) => `${t.tool}:${t.status}`).join(",")}`);
check(A.out.files.map((f) => f.path).join() === "hello.md", "deliverable collected from out/");
check(A.calls.length === 1 && A.calls[0].query === "invoice format", "tool bridge reached with the model's arguments (MCP over HTTP, bearer auth)");
check(A.events.some((e) => e.type === "text" && e.text === "All done."), "final text event");
check(A.events.filter((e) => e.type === "step_finish").length >= 2 && A.events.some((e) => e.type === "step_finish" && e.inputTokens > 0), "token usage reported in step_finish");
check(seenAuth.size === 1 && seenAuth.has("Bearer sk-virtual-smoke-1"), "model requests carry only the per-run key (from env, not config)");
check(A.gone, "work directory removed after the run");

// Run B: an ask (command outside the allow-list) is auto-rejected headlessly.
const B = await oneRun("runB", [{ tool: "bash", args: { command: "printf approved", description: "x" } }, { text: "after" }]);
const askEv = B.events.find((e) => e.type === "tool" && e.status === "error");
check(!!askEv && /rejected permission/i.test(askEv.error), "ask is auto-rejected in headless mode (tool_use error event)");
check(B.asks.some((a) => a.tool === "bash" && a.resource === "printf approved"), "stderr announces the rejected ask");

// Run C: the same command, once a human approved exactly that command.
const C = await oneRun("runC", [{ tool: "bash", args: { command: "printf approved", description: "x" } }, { text: "after" }], { approved: { shell: ["printf approved"], webfetch: [] } });
const cb = C.events.find((e) => e.type === "tool" && e.tool === "bash");
check(cb?.status === "completed" && cb.output.includes("approved"), "an approved command runs");

// Run D: dangerous command is denied by policy even for auto-approved hires.
const D = await oneRun("runD", [{ tool: "bash", args: { command: "sudo ls", description: "x" } }, { text: "after" }], { autoApprove: true });
const db = D.events.find((e) => e.type === "tool" && e.tool === "bash");
check(db?.status === "error" && !/rejected permission/i.test(db.error), `deny rule applies even with auto-approve (${(db?.error || "").slice(0, 70)})`);

// Run E: file access outside the workspace is refused.
const E = await oneRun("runE", [{ tool: "read", args: { filePath: "/etc/hostname" } }, { text: "after" }]);
const eb = E.events.find((e) => e.type === "tool" && e.tool === "read");
check(eb?.status === "error", `reading outside the workspace is refused (${(eb?.error || "").slice(0, 70)})`);

// Run F: does the CLI's web fetch go through the egress proxy? (informational: a process may ignore proxy variables)
script = [{ tool: "webfetch", args: { url: "http://blocked.example.invalid/x", format: "text" } }, { text: "after" }];
{
  const wd = await createWorkdir(root, "runFxxxx");
  const bridge = await startToolBridge([]);
  const proxy = await startEgressProxy([]);
  const config = buildOpencodeConfig({ oc: { shellAllow: [] }, litellmBaseUrl: llmUrl, model: "claude-sonnet-5-5", bridgeUrl: bridge.url, bridgeToken: bridge.token, autoApprove: true, systemPrompt: "x" });
  const env = buildChildEnv({ oc: { extraEnv: {} }, dirs: wd.dirs, configJson: JSON.stringify(config), litellmKey: "sk-virtual-smoke-1", proxyUrl: proxy.url });
  env.PATH = `${dirname(process.execPath)}:${env.PATH}`;
  await runOpencodeProcess({ bin, cwd: wd.work, env, message: "fetch", wallClockMs: 60_000, onLine: () => {}, onStderr: () => {} });
  console.log(`info ${proxy.blocked.includes("blocked.example.invalid") ? "web fetch went through the egress proxy and was blocked" : "web fetch did NOT use the egress proxy (needs a network policy for hard enforcement)"}`);
  await bridge.stop(); await proxy.stop(); await wd.destroy();
}

check(readdirSync(root).length === 0, "no per-run directories left behind");
llm.close(); rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : "\nreal OpenCode smoke: all checks passed");
process.exit(failed ? 1 : 0);
