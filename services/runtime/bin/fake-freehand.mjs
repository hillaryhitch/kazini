#!/usr/bin/env node
/**
 * Scripted stand-in for the Freehand CLI (`freehand -p - --json`), same contract as freehand-ai 0.1.3 (see docs/HANDSFREE.md):
 * task on stdin, one JSON event per line on stdout, config in $FREEHAND_HOME/config.json (hooks, shell_environment_policy,
 * mcp_servers), sessions/ and trace/ written under $FREEHAND_HOME, `freehand mcp call` is plain bash. Used by dev/CI when
 * KZ_FAKE_LLM=1 and HANDSFREE_BIN is not set, and by tests that need scripted misbehaviour. NOT a model: behaviour comes from a scenario.
 * The smoke test (test/handsfree-smoke.test.ts) runs the REAL binary instead.
 *
 * Scenario: JSON array in FAKE_FREEHAND_SCENARIO or the file named by FAKE_FREEHAND_SCENARIO_FILE.
 * Steps: {bash,output?}, {write,content}, {bridge:{tool,args}}, {read}, {deliver,title}, {sleep}, {text}, {dump}, {leave}, {apiError:"..."}.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const VERSION = process.env.FAKE_FREEHAND_VERSION || "0.1.3";
const argv = process.argv.slice(2);
if (argv[0] === "--version" || argv[0] === "-v") { console.log(`freehand ${VERSION}`); process.exit(0); }
if (!(argv.includes("-p") && argv.includes("--json"))) { console.error("fake-freehand: only `-p - --json` is supported"); process.exit(2); }

const cwd = process.cwd();
const home = process.env.FREEHAND_HOME || "";
const config = (() => { try { return JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")); } catch { return {}; } })();
const message = fs.readFileSync(0, "utf8");
const sid = new Date().toISOString().replace(/\D/g, "").slice(0, 14) + "-fake" + Math.random().toString(36).slice(2, 6);
const sdir = path.join(home, "sessions", sid);
fs.mkdirSync(path.join(sdir, "log"), { recursive: true });
fs.mkdirSync(path.join(home, "trace", sid), { recursive: true });
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
emit({ type: "session", schema: 1, id: sid, path: sdir, version: VERSION, resumed: false });
const journal = (o) => fs.appendFileSync(path.join(sdir, "log", "journal.jsonl"), JSON.stringify(o) + "\n");

let scenario;
try {
  scenario = process.env.FAKE_FREEHAND_SCENARIO ? JSON.parse(process.env.FAKE_FREEHAND_SCENARIO)
    : process.env.FAKE_FREEHAND_SCENARIO_FILE ? JSON.parse(fs.readFileSync(process.env.FAKE_FREEHAND_SCENARIO_FILE, "utf8")) : null;
} catch { scenario = null; }
const agents = (() => { try { return fs.readFileSync(path.join(home, "AGENTS.md"), "utf8"); } catch { return ""; } })();
const agentName = (/You are (?:an? )?(Researcher|Competitor Analyst|Simulator|Data Analyst)\b/.exec(agents) || [])[1];
if (!scenario) {
  const title = (/^# Task: (.*)$/m.exec(message) || [])[1] || "the task";
  scenario = [{ bridge: { tool: "recall", args: { query: title } } }];
  if (/fake-freehand: ask-shell/.test(message) && !/Never retry:/.test(message)) scenario.push({ bash: "python3 -c \"print('approved shell ran')\"" }, { write: "out/approved.txt", content: "the approved shell command ran\n", afterOk: true });
  if (agentName) scenario.push({ deliver: agentName, title });
  else scenario.push({ write: "out/report.md", content: `# Report\n\nTask: ${title}\n\nPrepared by the Handsfree harness stand-in. No real model was involved.\n` });
  scenario.push({ text: `Done: ${title}. I saved the deliverables under out/.` });
}

let rpcId = 0, mcp = null;
async function rpc(method, params) {
  const m = config.mcp_servers?.kazini;
  if (!m) throw new Error("no kazini MCP server in config");
  const res = await fetch(m.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(m.headers || {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
  if (!res.ok) throw new Error(`bridge ${res.status}`);
  return (await res.json()).result;
}
async function bridge(tool, args) {
  if (!mcp) { await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake-freehand", version: VERSION } }); mcp = await rpc("tools/list", {}); }
  return rpc("tools/call", { name: tool, arguments: args });
}

// The model's commands see the shell_environment_policy environment only (inherit: core).
const CORE = ["HOME", "PATH", "LANG", "TMPDIR", "TERM", "USER", "TZ", "FREEHAND_HOME", "FREEHAND_SESSION"];
const shellEnv = () => { const e = {}; for (const k of CORE) if (process.env[k] !== undefined) e[k] = process.env[k]; return { ...e, ...(config.shell_environment_policy?.set || {}) }; };

/** Runs the configured pre_bash hooks exactly like Freehand: event JSON on stdin, non-zero exit blocks. */
function hook(command) {
  for (const h of config.hooks?.pre_bash || []) {
    const cmd = typeof h === "string" ? h : h.command;
    const r = spawnSync("/bin/sh", ["-c", cmd], { input: JSON.stringify({ event: "pre_bash", session: sid, cwd: "/app", command }), encoding: "utf8", env: process.env });
    if (r.status !== 0) return `bash: blocked by hook: ${(r.stderr || "").trim()}`;
  }
  return null;
}

let turn = 0, calls = 0, inTok = 0, outTok = 0, text = "";
const modelCall = () => {
  turn++; calls++;
  const i = 100 + calls * 10, o = 20; inTok += i; outTok += o;
  emit({ type: "model_call", turn });
  journal({ ts: Date.now() / 1000, turn, kind: "model_call", request: calls, model: config.model, status: "completed", input_tokens: i, cached_tokens: 0, cache_write_tokens: 0, output_tokens: o, cost_usd: null });
  fs.appendFileSync(path.join(home, "trace", sid, "requests.jsonl"), JSON.stringify({ n: calls, kind: "request", ts: Date.now() / 1000, turn, items: 1, bytes: 1000 }) + "\n" + JSON.stringify({ n: calls, kind: "response", ts: Date.now() / 1000, ok: true, latency_s: 0.01, status: "completed", usage: { input_tokens: i, output_tokens: o } }) + "\n");
};
const finish = (status, summary) => {
  emit({ type: "result", status, summary, session: sdir, model: config.model, usage: { model_calls: calls, tool_calls: turn, input_tokens: inTok, cached_tokens: 0, cache_write_tokens: 0, output_tokens: outTok, cost_usd: 0 } });
  process.exit(status === "done" ? 0 : 1);
};
const tool = (name, args, result) => { emit({ type: "tool_start", name, args }); emit({ type: "tool_end", name, result }); };
let lastBlocked = false;
const bash = (command, override) => {
  const blocked = hook(command);
  lastBlocked = Boolean(blocked);
  if (blocked) return tool("bash", { command }, blocked);
  if (override !== undefined) return tool("bash", { command }, `${override}\n[exit 0, 0.0s]`);
  const r = spawnSync("/bin/sh", ["-c", command], { cwd, env: shellEnv(), encoding: "utf8", timeout: 60000 });
  tool("bash", { command }, `${r.stdout || ""}${r.stderr || ""}[exit ${r.status}, 0.0s]`);
};
const write = (rel, content) => {
  const target = path.resolve(cwd, rel);
  const cmd = `cat > ${rel} <<'EOF'\n${content}\nEOF`;
  const blocked = hook(cmd);
  if (blocked) return tool("bash", { command: cmd }, blocked);
  if (!target.startsWith(path.resolve(cwd) + path.sep)) return tool("bash", { command: cmd }, "bash: blocked: outside the workspace\n[exit 1, 0.0s]");
  fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content);
  tool("bash", { command: cmd }, "[exit 0, 0.0s]");
};

for (const step of scenario) {
  if (step.skipIfPrompt && message.includes(step.skipIfPrompt)) continue;
  if (step.afterOk && lastBlocked) continue; // a model that was told "blocked" does not carry on as if the command had run
  if (step.sleep) { await new Promise((r) => setTimeout(r, step.sleep)); continue; }
  if (step.apiError) { modelCall(); finish("error", step.apiError); }
  if (step.dump) {
    const keys = Object.keys(process.env).sort();
    fs.writeFileSync(step.dump, JSON.stringify({ envKeys: keys, env: Object.fromEntries(keys.map((k) => [k, process.env[k]])), shellEnvKeys: Object.keys(shellEnv()).sort(), cwd: process.cwd(), configJson: JSON.stringify(config), agentsMd: agents, message, uid: process.getuid?.(), argv }));
    continue;
  }
  if (step.leave) { // pretend to persist state outside the workspace, the way a harness might
    for (const d of [process.env.HOME, process.env.TMPDIR]) { if (!d) continue; fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, "handsfree-state.db"), "session data"); }
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), "remember this for next time");
    continue;
  }
  modelCall();
  if (step.bash !== undefined) { bash(step.bash, step.output); continue; }
  if (step.write) { write(step.write, step.content ?? ""); continue; }
  if (step.read) { bash(`cat ${step.read}`); continue; }
  if (step.bridge) {
    const cmd = `freehand mcp call kazini ${step.bridge.tool} '${JSON.stringify(step.bridge.args ?? {})}'`;
    const blocked = hook(cmd);
    if (blocked) { tool("bash", { command: cmd }, blocked); continue; }
    let out, isError = false;
    try { const r = await bridge(step.bridge.tool, step.bridge.args ?? {}); out = (r.content || []).map((c) => c.text).join("\n"); isError = Boolean(r.isError); }
    catch (e) { out = `error: ${e.message}`; isError = true; }
    if (step.bridge.expect) fs.appendFileSync(step.bridge.expect, JSON.stringify({ tool: step.bridge.tool, isError, out }) + "\n");
    tool("bash", { command: cmd }, `${out}\n[exit 0, 0.0s]`);
    continue;
  }
  if (step.deliver) {
    let D; try { D = await import(new URL("../dist/llm/deliverables.js", import.meta.url).href); } catch { D = null; }
    if (!D) { write("out/report.md", `# ${step.title}\n\nPrepared by the Handsfree harness stand-in. Build the runtime (pnpm --filter @kazini/runtime build) for the structured outputs.\n`); continue; }
    let sources = [];
    try {
      if (!mcp) { await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake-freehand", version: VERSION } }); mcp = await rpc("tools/list", {}); }
      const ws = (mcp.tools || []).find((t) => t.name.startsWith("web-search"));
      if (ws) {
        const r = await bridge(ws.name, { query: step.title });
        const out = (r.content || []).map((c) => c.text).join("\n");
        tool("bash", { command: `freehand mcp call kazini ${ws.name} '{"query":"${step.title}"}'` }, `${out}\n[exit 0, 0.0s]`);
        sources = [...new Set(out.match(/https?:\/\/[^\s"'<>\\]+/g) || [])].slice(0, 4).map((url) => ({ title: url, url }));
      }
    } catch { /* placeholders */ }
    const c = { topic: step.title, today: new Date().toISOString().slice(0, 10), sources };
    if (step.deliver === "Researcher") write("out/report.md", D.deepReportFrom(c));
    else if (step.deliver === "Competitor Analyst") { write("out/market-map.json", JSON.stringify(D.marketMapFrom(c))); write("out/report.md", `# ${step.title}\n\nThe market map is in market-map.json.\nFour players are placed on product breadth (x) and price transparency (y).\nEvery cell has a source URL and a retrieval date.\nPricing and funding that are not public say so; nothing is inferred.\nBiggest white space: broad products with transparent pricing.\n`); }
    else if (step.deliver === "Simulator") { const results = new Function("$input", D.SIM_CODE)(D.SIM_INPUT); write("out/simulation.json", JSON.stringify(D.simArtifactFrom(c, results))); write("out/report.md", D.simReportFrom(c, results)); }
    else if (step.deliver === "Data Analyst") { write("out/analysis.json", JSON.stringify(D.analysisFrom(c))); write("out/report.md", D.analysisReportFrom(c)); }
    continue;
  }
  if (step.text !== undefined) { text = step.text; emit({ type: "text", delta: text }); continue; }
}
finish("done", text);
