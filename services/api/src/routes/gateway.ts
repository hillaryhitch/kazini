/**
 * IDE gateway: Anthropic Messages and OpenAI Chat Completions compatible endpoints authenticated by a
 * per-hire key (kzk_...). Forwards to LiteLLM, meters tokens and agent time to the hire, enforces org policy,
 * and writes agent-trail entries with the prompt sealed. Outside /v1: no cookies, no CSRF; the key is the credential.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, eq, sql } from "drizzle-orm";
import { gatewayKeys, gatewayRequests, hires, orgs } from "../db/schema.js";
import { recordUsage } from "../lib/billing.js";
import { appendTrail } from "../lib/trail.js";
import { remainingKes } from "../lib/runs.js";
import {
  type Api, KeyRateLimiter, collectText, estimateTokens, extractKey, fakeReplyText, ipAllowed, keyUsable, policyOf, resolveKey, screenBody,
  type ResolvedKey,
} from "../lib/gateway.js";

class GwError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfterS?: number) { super(message); }
}

function sendError(reply: FastifyReply, api: Api, e: GwError) {
  if (e.retryAfterS) reply.header("retry-after", String(e.retryAfterS));
  const type = e.status === 429 ? "rate_limit_error" : e.status === 401 ? "authentication_error" : e.status === 403 ? "permission_error" : e.status === 402 ? "billing_error" : "invalid_request_error";
  return reply.status(e.status).send(api === "anthropic"
    ? { type: "error", error: { type, message: e.message, code: e.code } }
    : { error: { message: e.message, type, code: e.code } });
}

interface Usage { input: number; output: number }

export async function gatewayRoutes(app: FastifyInstance) {
  const { database, config, vault, pricing } = app.kz;
  const limiter = new KeyRateLimiter();
  const fake = config.KZ_FAKE_LLM || !config.LITELLM_BASE_URL;

  async function authenticate(req: FastifyRequest): Promise<ResolvedKey> {
    const k = extractKey(req.headers);
    if (!k) throw new GwError(401, "invalid_key", "Missing or malformed gateway key");
    const rk = await resolveKey(database, k);
    if (!rk || !keyUsable(rk)) throw new GwError(401, "invalid_key", "Gateway key is invalid, revoked or expired");
    if (!ipAllowed(rk.ipAllowlist, req.ip)) throw new GwError(403, "ip_not_allowed", "This key is not allowed from your IP address");
    const rl = limiter.check(rk.id, rk.rateLimitPerMin);
    if (!rl.ok) throw new GwError(429, "rate_limited", `Key rate limit of ${rk.rateLimitPerMin}/min exceeded`, rl.retryAfterS);
    return rk;
  }

  async function record(rk: ResolvedKey, runId: string | null, api: Api, model: string, usage: Usage, latencyMs: number, status: number, errorCode: string | null, screened: string | null, sensitive: Record<string, unknown>, summary: string) {
    await database.withOrg(rk.orgId, async (tx) => {
      if (status < 400 && runId) {
        await recordUsage(tx, pricing, { orgId: rk.orgId, runId, hireId: rk.hireId, model, inputTokens: usage.input, outputTokens: usage.output, activeSeconds: Math.max(0.2, latencyMs / 1000) });
      }
      await tx.insert(gatewayRequests).values({ orgId: rk.orgId, keyId: rk.id, hireId: rk.hireId, api, model, inputTokens: usage.input, outputTokens: usage.output, latencyMs, status, errorCode, screened });
      await tx.update(gatewayKeys).set({
        lastUsedAt: new Date(), requestCount: sql`${gatewayKeys.requestCount} + 1`,
        inputTokens: sql`${gatewayKeys.inputTokens} + ${usage.input}`, outputTokens: sql`${gatewayKeys.outputTokens} + ${usage.output}`,
      }).where(and(eq(gatewayKeys.orgId, rk.orgId), eq(gatewayKeys.id, rk.id)));
      await appendTrail(tx, vault, rk.orgId, [
        { runId, kind: "llm.request", actor: "agent", summary: `IDE request via gateway (${api}), ${usage.input} input tokens`, data: { model, api }, sensitive: { prompt: sensitive.prompt } },
        { runId, kind: "gateway.request", actor: "agent", summary, data: { keyId: rk.id, api, model, inputTokens: usage.input, outputTokens: usage.output, latencyMs, status, ...(errorCode ? { errorCode } : {}), ...(screened ? { screened } : {}) }, sensitive: { response: sensitive.response } },
      ]);
    });
  }

  async function handle(req: FastifyRequest, reply: FastifyReply, api: Api) {
    let rk: ResolvedKey;
    try { rk = await authenticate(req); } catch (e) { if (e instanceof GwError) return sendError(reply, api, e); throw e; }
    const started = performance.now();
    const body = (req.body ?? {}) as Record<string, unknown>;
    let ctx: { runId: string | null; policy: ReturnType<typeof policyOf> } | null = null;
    let model = typeof body.model === "string" ? body.model : config.LITELLM_MODEL;
    let screened: string | null = null;
    try {
      ctx = await database.withOrg(rk.orgId, async (tx) => {
        const [h] = await tx.select().from(hires).where(and(eq(hires.orgId, rk.orgId), eq(hires.id, rk.hireId))).limit(1);
        const [o] = await tx.select({ settings: orgs.settings }).from(orgs).where(eq(orgs.id, rk.orgId)).limit(1);
        const [k] = await tx.select({ runId: gatewayKeys.runId }).from(gatewayKeys).where(eq(gatewayKeys.id, rk.id)).limit(1);
        if (!h || h.status !== "active") throw new GwError(403, "hire_inactive", "The agent behind this key is paused or released");
        if (remainingKes(h.budgetCapKes, h.spentKes) <= 0) throw new GwError(402, "budget_exhausted", "This agent's hours for the month are used up. Ask an admin to raise the budget.");
        return { runId: k?.runId ?? null, policy: policyOf(o?.settings) };
      });
      const { policy } = ctx;
      if (!Array.isArray(body.messages) || body.messages.length === 0) throw new GwError(400, "invalid_request", "messages is required");
      // Model policy: with an allowlist, the requested model must be on it; without one the configured model is always used.
      if (policy.allowedModels.length) {
        if (!policy.allowedModels.includes(model)) throw new GwError(403, "model_not_allowed", `Model "${model}" is not allowed by your organisation. Allowed: ${policy.allowedModels.join(", ")}`);
      } else model = config.LITELLM_MODEL;
      const requested = Number(body.max_tokens ?? body.max_completion_tokens ?? 0);
      const cap = Math.min(policy.maxTokens, requested > 0 ? requested : policy.maxTokens);
      if (api === "anthropic") body.max_tokens = cap;
      else { body.max_tokens = cap; delete body.max_completion_tokens; }
      const outcome = screenBody(body, policy.screening);
      if (outcome.action === "block") throw new GwError(400, "prompt_blocked", `Blocked by organisation policy: ${outcome.reason}`);
      if (outcome.action === "redact") screened = `redacted ${outcome.redactions}`;
      body.model = model;
    } catch (e) {
      if (!(e instanceof GwError)) throw e;
      await record(rk, ctx?.runId ?? null, api, model, { input: 0, output: 0 }, Math.round(performance.now() - started), e.status, e.code, null, {}, `Gateway request rejected: ${e.code}`).catch((err) => req.log.error({ err }, "gateway trail failed"));
      return sendError(reply, api, e);
    }

    const promptText = collectText(body);
    const wantStream = body.stream === true;
    if (api === "openai" && wantStream) body.stream_options = { ...(body.stream_options as object | undefined), include_usage: true };
    const ids = { runId: ctx.runId };
    const finish = async (usage: Usage, text: string, status = 200, errorCode: string | null = null) => {
      const ms = Math.round(performance.now() - started);
      try {
        await record(rk, ids.runId, api, model, usage, ms, status, errorCode, screened, { prompt: promptText.slice(0, 100_000), response: text.slice(0, 100_000) },
          `Gateway ${api} ${status < 400 ? "completed" : "failed"}: ${model}, ${usage.input}+${usage.output} tokens, ${ms} ms`);
      } catch (err) { req.log.error({ err }, "gateway metering failed"); }
    };

    // ---- offline model ----
    if (fake) {
      const text = fakeReplyText(body);
      const usage = { input: estimateTokens(promptText) + 8, output: estimateTokens(text) + 4 };
      if (!wantStream) {
        await finish(usage, text);
        return reply.send(api === "anthropic"
          ? { id: "msg_kz_fake", type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: usage.input, output_tokens: usage.output } }
          : { id: "chatcmpl-kz-fake", object: "chat.completion", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output } });
      }
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const ev = (e: string, d: unknown) => raw.write(api === "anthropic" ? `event: ${e}\ndata: ${JSON.stringify(d)}\n\n` : `data: ${JSON.stringify(d)}\n\n`);
      if (api === "anthropic") {
        ev("message_start", { type: "message_start", message: { id: "msg_kz_fake", type: "message", role: "assistant", model, content: [], usage: { input_tokens: usage.input, output_tokens: 1 } } });
        ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        for (const part of text.match(/.{1,24}/g) ?? []) ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } });
        ev("content_block_stop", { type: "content_block_stop", index: 0 });
        ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output } });
        ev("message_stop", { type: "message_stop" });
      } else {
        const base = { id: "chatcmpl-kz-fake", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
        for (const part of text.match(/.{1,24}/g) ?? []) ev("", { ...base, choices: [{ index: 0, delta: { content: part }, finish_reason: null }] });
        ev("", { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        ev("", { ...base, choices: [], usage: { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output } });
        raw.write("data: [DONE]\n\n");
      }
      await finish(usage, text);
      raw.end();
      return reply;
    }

    // ---- LiteLLM ----
    const url = `${config.LITELLM_BASE_URL!.replace(/\/+$/, "")}${api === "anthropic" ? "/v1/messages" : "/v1/chat/completions"}`;
    const headers: Record<string, string> = { "content-type": "application/json", ...(config.LITELLM_API_KEY ? { authorization: `Bearer ${config.LITELLM_API_KEY}` } : {}) };
    if (api === "anthropic" && typeof req.headers["anthropic-version"] === "string") headers["anthropic-version"] = req.headers["anthropic-version"];
    let up: Response;
    try { up = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(config.GATEWAY_TIMEOUT_MS) }); }
    catch { await finish({ input: 0, output: 0 }, "", 502, "upstream_unreachable"); return sendError(reply, api, new GwError(502, "upstream_unreachable", "The model service is unreachable")); }

    if (!wantStream || !up.ok || !up.body) {
      const txt = await up.text();
      let json: Record<string, any> | null = null; try { json = JSON.parse(txt); } catch { /* not json */ }
      const u = json?.usage ?? {};
      const usage = { input: Number(u.input_tokens ?? u.prompt_tokens ?? estimateTokens(promptText)), output: Number(u.output_tokens ?? u.completion_tokens ?? 0) };
      const out = api === "anthropic" ? (json?.content ?? []).map((c: any) => c.text ?? "").join("") : json?.choices?.[0]?.message?.content ?? "";
      await finish(up.ok ? usage : { input: 0, output: 0 }, typeof out === "string" ? out : "", up.status, up.ok ? null : "upstream_error");
      return reply.status(up.status).header("content-type", up.headers.get("content-type") ?? "application/json").send(txt);
    }
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const usage: Usage = { input: 0, output: 0 };
    let text = "", tail = "";
    const reader = up.body.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        raw.write(value);
        tail += dec.decode(value, { stream: true });
        const lines = tail.split("\n"); tail = lines.pop() ?? "";
        for (const l of lines) {
          if (!l.startsWith("data:")) continue;
          const d = l.slice(5).trim();
          if (!d || d === "[DONE]") continue;
          try {
            const j = JSON.parse(d);
            if (j.type === "message_start") usage.input = Number(j.message?.usage?.input_tokens ?? 0);
            if (j.type === "message_delta") usage.output = Number(j.usage?.output_tokens ?? usage.output);
            if (j.type === "content_block_delta" && j.delta?.text) text += j.delta.text;
            if (j.usage?.prompt_tokens !== undefined) { usage.input = Number(j.usage.prompt_tokens); usage.output = Number(j.usage.completion_tokens ?? 0); }
            if (j.choices?.[0]?.delta?.content) text += j.choices[0].delta.content;
          } catch { /* partial or non-JSON line */ }
        }
      }
    } catch { /* client went away or upstream broke: meter what we saw */ }
    if (!usage.input) usage.input = estimateTokens(promptText);
    if (!usage.output) usage.output = estimateTokens(text);
    // Meter before closing the stream so a finished response always means a recorded one.
    await finish(usage, text);
    raw.end();
    return reply;
  }

  app.post("/gateway/anthropic/v1/messages", { bodyLimit: 8 * 1024 * 1024 }, (req, reply) => handle(req, reply, "anthropic"));
  app.post("/gateway/openai/v1/chat/completions", { bodyLimit: 8 * 1024 * 1024 }, (req, reply) => handle(req, reply, "openai"));
  app.get("/gateway/openai/v1/models", async (req, reply) => {
    let rk: ResolvedKey;
    try { rk = await authenticate(req); } catch (e) { if (e instanceof GwError) return sendError(reply, "openai", e); throw e; }
    const [o] = await database.withOrg(rk.orgId, (tx) => tx.select({ settings: orgs.settings }).from(orgs).where(eq(orgs.id, rk.orgId)).limit(1));
    const p = policyOf(o?.settings);
    const ids = p.allowedModels.length ? p.allowedModels : [config.LITELLM_MODEL];
    return { object: "list", data: ids.map((id) => ({ id, object: "model", created: 0, owned_by: "kazini" })) };
  });
}
