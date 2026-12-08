#!/usr/bin/env node
/**
 * Does YOUR LiteLLM serve what Handsfree needs for the configured model? Makes real (tiny) model calls, so it needs a real LiteLLM
 * and costs a fraction of a cent. It could NOT be run in the build sandbox, so it is the way to settle HANDSFREE_PROVIDER:
 *   LITELLM_BASE_URL=https://litellm.example.com/v1 LITELLM_API_KEY=sk-... [LITELLM_MODEL=claude-sonnet-5-5] node scripts/verify-handsfree-litellm.mjs
 * Checks: 1) Anthropic Messages  POST {base}/v1/messages (what HANDSFREE_PROVIDER=anthropic uses, with Freehand's own request shape)
 *         2) OpenAI chat         POST {base}/v1/chat/completions (HANDSFREE_PROVIDER=openai-chat)
 *         3) a virtual key with a tiny max_budget works and a call over budget fails with a budget error (what Kazini maps to "stopped: budget")
 * Exit 0 = at least one path works (it prints which provider to set), 1 = neither works or a check failed, 2 = could not run (missing env).
 */
const need = (k) => { const v = process.env[k]; if (!v) { console.error(`CANNOT RUN: set ${k}. Nothing was verified; whether LiteLLM serves Messages for this model is UNCONFIRMED.`); process.exit(2); } return v; };
const base = need("LITELLM_BASE_URL").replace(/\/+$/, ""), key = need("LITELLM_API_KEY");
const model = process.env.LITELLM_MODEL || "claude-sonnet-5-5";
const root = base.replace(/\/v1$/, "");
let bad = 0;
const post = async (url, body, k = key, headers = {}) => {
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${k}`, "x-api-key": k, "anthropic-version": "2023-06-01", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    return { status: r.status, text: await r.text() };
  } catch (e) { return { status: 0, text: String(e) }; }
};
const ok = (cond, msg) => { console.log(`${cond ? "ok  " : "FAIL"} ${msg}`); if (!cond) bad++; return cond; };

const m = await post(`${root}/v1/messages`, { model, max_tokens: 16, messages: [{ role: "user", content: "Reply with the single word: pong" }] });
const messages = m.status === 200 && /pong/i.test(m.text);
console.log(`${messages ? "ok  " : "info"} Anthropic Messages on ${root}/v1/messages -> HTTP ${m.status}${messages ? "" : ` ${m.text.slice(0, 160)}`}`);
const c = await post(`${root}/v1/chat/completions`, { model, max_tokens: 16, messages: [{ role: "user", content: "Reply with the single word: pong" }] });
const chat = c.status === 200 && /pong/i.test(c.text);
console.log(`${chat ? "ok  " : "info"} OpenAI chat completions on ${root}/v1/chat/completions -> HTTP ${c.status}${chat ? "" : ` ${c.text.slice(0, 160)}`}`);
if (!messages && !chat) { ok(false, `neither path answered for model "${model}"; Handsfree cannot run until one does`); }

// virtual key with a tiny budget: the call that goes over must fail with a budget error
const k = await post(`${root}/key/generate`, { models: [model], max_budget: 0.0001, duration: "10m", key_alias: `kz-hf-verify-${Date.now()}` });
let vkey = null;
try { vkey = JSON.parse(k.text).key; } catch { /* below */ }
if (ok(Boolean(vkey), `LiteLLM minted a virtual key with max_budget (HTTP ${k.status})`)) {
  const path = messages ? `${root}/v1/messages` : `${root}/v1/chat/completions`;
  const big = { model, max_tokens: 400, messages: [{ role: "user", content: "Write 300 words about rivers." }] };
  let over = null;
  for (let i = 0; i < 6 && !over; i++) { const r = await post(path, big, vkey); if (r.status !== 200) over = r; }
  ok(Boolean(over) && /budget/i.test(over.text), `a call over the key's budget is refused with a budget error (${over ? `HTTP ${over.status}: ${over.text.slice(0, 120)}` : "never refused: max_budget is NOT enforced"})`);
  await post(`${root}/key/delete`, { keys: [vkey] });
}
const provider = messages ? "anthropic" : chat ? "openai-chat" : null;
if (provider) console.log(`\nSet HANDSFREE_PROVIDER=${messages && chat ? "anthropic (openai-chat also works)" : provider}`);
console.log(bad ? `\n${bad} check(s) failed` : "\nLiteLLM verified for Handsfree");
process.exit(bad ? 1 : 0);
