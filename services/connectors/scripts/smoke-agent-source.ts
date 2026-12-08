/**
 * Live smoke test for an imported-agent connector against the REAL service, with YOUR credentials.
 * Fails loudly (exit 1) on the first problem. Run through scripts/smoke-agent-source.sh, which checks the environment.
 *   describe -> proves the credentials and the resource name; invoke -> sends one harmless question and expects text back.
 * Nothing is stored; the credential only lives in this process.
 */
import { loadConfig } from "../src/config.js";
import { buildServer } from "../src/server.js";

const TOKEN = "smoke-internal-token-0123456789abcdef";
const type = process.argv[2] ?? "";
const need = (k: string): string => { const v = process.env[k]; if (!v) { console.error(`FAIL missing ${k}`); process.exit(2); } return v; };

const specs: Record<string, () => { connector: string; input: Record<string, unknown>; credential: { type: string; data: Record<string, string> } }> = {
  agentcore: () => ({ connector: "agent-agentcore", input: { agentRuntimeArn: need("SMOKE_AGENTCORE_ARN") }, credential: { type: "custom", data: { accessKeyId: need("AWS_ACCESS_KEY_ID"), secretAccessKey: need("AWS_SECRET_ACCESS_KEY"), ...(process.env.AWS_SESSION_TOKEN ? { sessionToken: process.env.AWS_SESSION_TOKEN } : {}) } } }),
  "copilot-studio": () => ({ connector: "agent-copilot-studio", input: {}, credential: { type: "custom", data: process.env.SMOKE_COPILOT_DIRECTLINE_SECRET ? { directLineSecret: process.env.SMOKE_COPILOT_DIRECTLINE_SECRET } : { tokenEndpoint: need("SMOKE_COPILOT_TOKEN_ENDPOINT") } } }),
  vertex: () => ({ connector: "agent-vertex", input: { resource: need("SMOKE_VERTEX_RESOURCE") }, credential: { type: "custom", data: process.env.SMOKE_GOOGLE_ACCESS_TOKEN ? { accessToken: process.env.SMOKE_GOOGLE_ACCESS_TOKEN } : { serviceAccountJson: need("SMOKE_GOOGLE_SA_JSON") } } }),
  agentspace: () => ({ connector: "agent-agentspace", input: { engine: need("SMOKE_AGENTSPACE_ENGINE"), ...(process.env.SMOKE_AGENTSPACE_AGENT_ID ? { agentId: process.env.SMOKE_AGENTSPACE_AGENT_ID } : {}) }, credential: { type: "custom", data: process.env.SMOKE_GOOGLE_ACCESS_TOKEN ? { accessToken: process.env.SMOKE_GOOGLE_ACCESS_TOKEN } : { serviceAccountJson: need("SMOKE_GOOGLE_SA_JSON") } } }),
};
if (!specs[type]) { console.error(`usage: smoke-agent-source.ts <${Object.keys(specs).join("|")}>`); process.exit(2); }
const spec = specs[type]!();

const config = loadConfig({ KZ_INTERNAL_TOKEN: TOKEN, KZ_FAKE_LLM: "0" });
const { app } = await buildServer({ config, logger: false });
const exec = async (action: string, input: Record<string, unknown>) => {
  const res = await app.inject({ method: "POST", url: "/execute", headers: { "x-kz-internal-token": TOKEN }, payload: { orgId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", connector: spec.connector, action, input, credential: spec.credential } });
  return res.json() as { ok: boolean; output?: any; error?: string; code?: string };
};
const fail = (msg: string): never => { console.error(`FAIL ${msg}`); process.exit(1); };

const d = await exec("describe", spec.input);
if (!d.ok) fail(`${spec.connector} describe: ${d.code} ${d.error}`);
console.log(`ok   describe: protocol=${d.output.protocol} name=${JSON.stringify(d.output.name)}`);
const r = await exec("invoke", { ...spec.input, task: process.env.SMOKE_TASK ?? "Reply with the single word: pong", timeoutMs: 90_000 });
if (!r.ok) fail(`${spec.connector} invoke: ${r.code} ${r.error}`);
if (typeof r.output?.text !== "string" || !r.output.text.trim()) fail("invoke returned no text");
console.log(`ok   invoke: ${JSON.stringify(String(r.output.text).slice(0, 120))}`);
console.log(`\n${spec.connector}: smoke passed`);
await app.close();
process.exit(0);
