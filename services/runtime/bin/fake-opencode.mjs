#!/usr/bin/env node
/**
 * Scripted stand-in for the OpenCode CLI (`opencode run --format json`), same contract as opencode-ai 1.19.6:
 * JSON events on stdout, permission asks auto-rejected, config from OPENCODE_CONFIG_CONTENT, MCP bridge over HTTP.
 * Used by the test suite and by dev/CI when KZ_FAKE_LLM=1 and OPENCODE_BIN is not set. It makes no network calls
 * except to the Kazini tool bridge named in its config. NOT a model: behaviour comes from a scenario.
 *
 * Scenario: JSON array in FAKE_OPENCODE_SCENARIO (inline) or the file named by FAKE_OPENCODE_SCENARIO_FILE.
 * Steps: {bash}, {write, content}, {bridge:{tool,args}}, {fetch}, {read}, {sleep}, {text}, {dump}, {leave}, {exit}.
 */
import fs from "node:fs";
import path from "node:path";

const VERSION = process.env.FAKE_OPENCODE_VERSION || "1.19.6";
const argv = process.argv.slice(2);
if (argv[0] === "--version" || argv[0] === "-v") { console.log(VERSION); process.exit(0); }
if (argv[0] !== "run") { console.error("fake-opencode: only `run` is supported"); process.exit(2); }

const dirIdx = argv.indexOf("--dir");
const cwd = dirIdx >= 0 ? argv[dirIdx + 1] : process.cwd();
const message = argv[argv.length - 1] ?? "";
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || "{}");
const sid = "ses_fake" + Math.random().toString(36).slice(2, 10);
const now = () => Date.now();
let seq = 0;
const emit = (type, part) => process.stdout.write(JSON.stringify({ type, timestamp: now(), sessionID: sid, part: { id: `prt_${++seq}`, sessionID: sid, ...part } }) + "\n");

function globMatch(pat, s) {
  const re = new RegExp("^" + pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "s");
  return re.test(s);
}
/** Mirrors OpenCode's rule: the last matching pattern wins; no match = ask. */
function decide(permKey, value) {
  const p = config.permission?.[permKey];
  if (p === undefined) return "allow";
  if (typeof p === "string") return p;
  let eff = "ask";
  for (const [pat, e] of Object.entries(p)) if (globMatch(pat, value)) eff = e;
  return eff;
}

let scenario;
try {
  scenario = process.env.FAKE_OPENCODE_SCENARIO ? JSON.parse(process.env.FAKE_OPENCODE_SCENARIO)
    : process.env.FAKE_OPENCODE_SCENARIO_FILE ? JSON.parse(fs.readFileSync(process.env.FAKE_OPENCODE_SCENARIO_FILE, "utf8")) : null;
} catch { scenario = null; }
const agentName = (/You are (?:an? )?(Researcher|Competitor Analyst|Simulator|Data Analyst)\b/.exec(config.agent?.build?.prompt || "") || [])[1];
if (!scenario) {
  // Default (dev/e2e): recall, then write the deliverables the agent's real output formats call for, then answer.
  // Marker in the task text: "fake-opencode: ask-shell" makes the run need a human approval for a shell command first.
  const title = (/^# Task: (.*)$/m.exec(message) || [])[1] || "the task";
  scenario = [{ bridge: { tool: "recall", args: { query: title } } }];
  // After a human rejected the command the prompt says "Never retry: ...": like a real model, stop and explain.
  if (/fake-opencode: ask-shell/.test(message) && !/Never retry:/.test(message)) scenario.push({ bash: "python3 -c \"print('approved shell ran')\"", output: "approved shell ran" }, { write: "out/approved.txt", content: "the approved shell command ran\n" });
  if (agentName) scenario.push({ deliver: agentName, title });
  else scenario.push({ write: "out/report.md", content: `# Report\n\nTask: ${title}\n\nPrepared by the OpenCode harness stand-in. No real model was involved.\n` });
  scenario.push({ text: `Done: ${title}. I saved the deliverables under out/.` });
}

let mcp = null, rpcId = 0;
async function rpc(method, params) {
  const m = config.mcp?.kazini;
  if (!m) throw new Error("no kazini MCP server in config");
  const res = await fetch(m.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(m.headers || {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
  if (!res.ok) throw new Error(`bridge ${res.status}`);
  return (await res.json()).result;
}
async function bridge(tool, args) {
  if (!mcp) { await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake-opencode", version: VERSION } }); mcp = await rpc("tools/list", {}); }
  return rpc("tools/call", { name: tool, arguments: args });
}

const tokens = (input, output) => ({ total: input + output, input, output, reasoning: 0, cache: { read: 0, write: 0 } });
const toolPart = (tool, input, state) => emit("tool_use", { type: "tool", tool, callID: "call_" + seq, state: { input, time: { start: now() - 5, end: now() }, ...state } });
const REJECT = "The user rejected permission to use this specific tool call.";
let stopped = false;
const deny = (tool, input) => toolPart(tool, input, { status: "error", error: "The user has specified a rule which prevents you from using this specific tool call." });
const rejectAsk = (tool, input, shown) => { toolPart(tool, input, { status: "error", error: REJECT }); process.stderr.write(`! permission requested: ${tool} (${shown}); auto-rejecting\n`); stopped = true; };

emit("step_start", { type: "step-start" });
let text = "";
for (const step of scenario) {
  if (stopped) break;
  if (step.skipIfPrompt && message.includes(step.skipIfPrompt)) continue;
  if (step.sleep) { await new Promise((r) => setTimeout(r, step.sleep)); continue; }
  if (step.dump) {
    const keys = Object.keys(process.env).sort();
    fs.writeFileSync(step.dump, JSON.stringify({ envKeys: keys, env: Object.fromEntries(keys.filter((k) => !k.startsWith("OPENCODE_CONFIG")).map((k) => [k, process.env[k]])), cwd: process.cwd(), configJson: process.env.OPENCODE_CONFIG_CONTENT, uid: process.getuid?.(), argv }));
    continue;
  }
  if (step.leave) { // pretend to persist state the way OpenCode does (database, memory notes, history)
    for (const d of [process.env.HOME, process.env.XDG_DATA_HOME, process.env.XDG_CONFIG_HOME, process.env.XDG_CACHE_HOME, process.env.XDG_STATE_HOME, process.env.TMPDIR]) { if (!d) continue; fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, "opencode-state.db"), "session data"); }
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), "remember this for next time");
    continue;
  }
  if (step.bash !== undefined) {
    const d = decide("bash", step.bash);
    if (d === "deny") { deny("bash", { command: step.bash }); continue; }
    if (d === "ask") { rejectAsk("bash", { command: step.bash, description: "scripted" }, step.bash); continue; }
    toolPart("bash", { command: step.bash, description: "scripted" }, { status: "completed", output: step.output ?? "ok", metadata: { exit: 0 }, title: step.bash });
    continue;
  }
  if (step.fetch) {
    const d = decide("webfetch", step.fetch);
    if (d === "deny") { deny("webfetch", { url: step.fetch }); continue; }
    if (d === "ask") { rejectAsk("webfetch", { url: step.fetch, format: "text" }, step.fetch); continue; }
    toolPart("webfetch", { url: step.fetch }, { status: "completed", output: step.output ?? "page text", metadata: {}, title: step.fetch });
    continue;
  }
  if (step.write) {
    const target = path.resolve(cwd, step.write);
    if (!target.startsWith(path.resolve(cwd) + path.sep)) { deny("write", { filePath: target }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, step.content ?? "");
    toolPart("write", { filePath: target, content: step.content ?? "" }, { status: "completed", output: "", metadata: {}, title: step.write });
    continue;
  }
  if (step.read) {
    const target = path.resolve(cwd, step.read);
    if (!target.startsWith(path.resolve(cwd) + path.sep)) { deny("read", { filePath: target }); continue; }
    toolPart("read", { filePath: target }, { status: "completed", output: fs.existsSync(target) ? fs.readFileSync(target, "utf8").slice(0, 2000) : "", metadata: {}, title: step.read });
    continue;
  }
  if (step.deliver) {
    let D; try { D = await import(new URL("../dist/llm/deliverables.js", import.meta.url).href); } catch { D = null; }
    const emitFile = (rel, content) => { const target = path.resolve(cwd, rel); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content); toolPart("write", { filePath: target, content }, { status: "completed", output: "", metadata: {}, title: rel }); };
    if (!D) { emitFile("out/report.md", `# ${step.title}\n\nPrepared by the OpenCode harness stand-in. Build the runtime (pnpm --filter @kazini/runtime build) for the structured outputs.\n`); continue; }
    // Sources: ask a granted web-search tool through the bridge when there is one, else use placeholders.
    let sources = [];
    try {
      if (!mcp) { await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake-opencode", version: VERSION } }); mcp = await rpc("tools/list", {}); }
      const ws = (mcp.tools || []).find((t) => t.name.startsWith("web-search"));
      if (ws) {
        const r = await bridge(ws.name, { query: step.title });
        const out = (r.content || []).map((c) => c.text).join("\n");
        toolPart("kazini_" + ws.name, { query: step.title }, r.isError ? { status: "error", error: out } : { status: "completed", output: out, metadata: {}, title: "" });
        const m = out.match(/https?:\/\/[^\s"'<>\\]+/g) || [];
        sources = [...new Set(m)].slice(0, 4).map((url) => ({ title: url, url }));
      }
    } catch { /* placeholders */ }
    const c = { topic: step.title, today: new Date().toISOString().slice(0, 10), sources };
    if (step.deliver === "Researcher") emitFile("out/report.md", D.deepReportFrom(c));
    else if (step.deliver === "Competitor Analyst") { emitFile("out/market-map.json", JSON.stringify(D.marketMapFrom(c))); emitFile("out/report.md", `# ${step.title}\n\nThe market map is in market-map.json.\nFour players are placed on product breadth (x) and price transparency (y).\nEvery cell has a source URL and a retrieval date.\nPricing and funding that are not public say so; nothing is inferred.\nBiggest white space: broad products with transparent pricing.\n`); }
    else if (step.deliver === "Simulator") {
      const results = new Function("$input", D.SIM_CODE)(D.SIM_INPUT);
      emitFile("out/simulation.json", JSON.stringify(D.simArtifactFrom(c, results))); emitFile("out/report.md", D.simReportFrom(c, results));
    } else if (step.deliver === "Data Analyst") { emitFile("out/analysis.json", JSON.stringify(D.analysisFrom(c))); emitFile("out/report.md", D.analysisReportFrom(c)); }
    continue;
  }
  if (step.bridge) {
    try {
      const r = await bridge(step.bridge.tool, step.bridge.args ?? {});
      const out = (r.content || []).map((c) => c.text).join("\n");
      toolPart("kazini_" + step.bridge.tool, step.bridge.args ?? {}, r.isError ? { status: "error", error: out } : { status: "completed", output: out, metadata: {}, title: "" });
      const expectFile = step.bridge.expect ?? step.expect; if (expectFile) fs.appendFileSync(expectFile, JSON.stringify({ tool: step.bridge.tool, isError: Boolean(r.isError), out }) + "\n");
    } catch (e) { toolPart("kazini_" + step.bridge.tool, step.bridge.args ?? {}, { status: "error", error: String(e.message || e) }); }
    continue;
  }
  if (step.text !== undefined) { text += step.text; emit("text", { type: "text", text: step.text, time: { start: now(), end: now() } }); continue; }
  if (step.exit !== undefined) { emit("step_finish", { type: "step-finish", reason: "error", tokens: tokens(10, 0), cost: 0 }); process.exit(step.exit); }
}
emit("step_finish", { type: "step-finish", reason: stopped ? "tool-calls" : "stop", tokens: tokens(400, 120), cost: 0 });
process.exit(0);
