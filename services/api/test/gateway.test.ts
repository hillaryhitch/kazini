/**
 * IDE gateway: per-hire keys, Anthropic/OpenAI compatible endpoints, metering, policy, revocation and secrecy.
 * The upstream is a local mock LiteLLM so the forwarded request can be inspected.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { createOrg, createTemplate, loggedIn, makeApp, ownerDb, type TestApp } from "./helpers.js";
import { auditLogs, gatewayKeys, gatewayRequests, hires, runEvents } from "../src/db/schema.js";
import { entryHash } from "../src/lib/trail.js";
import { generateKey, ipAllowed, screenBody } from "../src/lib/gateway.js";

const seen: Array<{ url: string; body: any; auth: string | undefined }> = [];
let upstream: http.Server;
let t: TestApp;

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      seen.push({ url: req.url ?? "", body, auth: req.headers.authorization });
      const anthropic = req.url === "/v1/messages";
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (anthropic) {
          res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 21, output_tokens: 1 } } })}\n\n`);
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello " } })}\n\n`);
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world" } })}\n\n`);
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } })}\n\n`);
          res.write(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi there" } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 17, completion_tokens: 6 } })}\n\n`);
          res.write("data: [DONE]\n\n");
        }
        return res.end();
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(anthropic
        ? { id: "m1", type: "message", role: "assistant", content: [{ type: "text", text: "pong" }], usage: { input_tokens: 30, output_tokens: 12 } }
        : { id: "c1", choices: [{ message: { role: "assistant", content: "pong" } }], usage: { prompt_tokens: 25, completion_tokens: 10 } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const port = (upstream.address() as AddressInfo).port;
  t = await makeApp({ KZ_FAKE_LLM: "0", LITELLM_BASE_URL: `http://127.0.0.1:${port}`, LITELLM_API_KEY: "sk-upstream-secret", LITELLM_MODEL: "kz-model" });
});
afterAll(async () => { await t.app.close(); upstream.close(); });

async function setup(opts: { budget?: number; policy?: Record<string, unknown> } = {}) {
  const org = await createOrg({ markupPct: 10 });
  const tpl = await createTemplate(undefined, 600, { features: ["gateway"], category: "engineering" });
  const admin = await loggedIn(t.app, org.id, "admin");
  if (opts.policy) expect((await admin.c.patch("/v1/orgs/current", { settings: { gateway: opts.policy } })).statusCode).toBe(200);
  const res = await admin.c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: opts.budget ?? 5000 });
  expect(res.statusCode).toBe(201);
  const hire = res.json().hire;
  const key = res.json().gatewayKey.key as string;
  return { org, tpl, admin, hire, key, first: res.json().gatewayKey };
}
const msg = (key: string, body: object = {}, headers: Record<string, string> = {}, ip?: string) => t.app.inject({
  method: "POST", url: "/gateway/anthropic/v1/messages", remoteAddress: ip,
  headers: { "x-api-key": key, "anthropic-version": "2023-06-01", ...headers },
  payload: { model: "claude-sonnet-4", max_tokens: 100, messages: [{ role: "user", content: "ping" }], ...body },
});
const oai = (key: string, body: object = {}) => t.app.inject({
  method: "POST", url: "/gateway/openai/v1/chat/completions", headers: { authorization: `Bearer ${key}` },
  payload: { model: "gpt-x", messages: [{ role: "user", content: "ping" }], ...body },
});

describe("key format and unit helpers", () => {
  it("keys are kzk_ + 32 random bytes, unique, and only the hash is derivable", () => {
    const a = generateKey(), b = generateKey();
    expect(a.key.startsWith("kzk_")).toBe(true);
    expect(Buffer.from(a.key.slice(4), "base64url").length).toBe(32);
    expect(a.key).not.toBe(b.key);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.prefix.length).toBe(12);
  });
  it("ip allowlist: exact, CIDR, IPv4-mapped, empty list allows all", () => {
    expect(ipAllowed([], "1.2.3.4")).toBe(true);
    expect(ipAllowed(["10.0.0.0/24"], "10.0.0.77")).toBe(true);
    expect(ipAllowed(["10.0.0.0/24"], "10.0.1.1")).toBe(false);
    expect(ipAllowed(["203.0.113.9"], "::ffff:203.0.113.9")).toBe(true);
  });
  it("screening blocks or redacts secrets and personal data", () => {
    const b = () => ({ messages: [{ role: "user", content: "token AKIAIOSFODNN7EXAMPLE and mail jane.doe@example.com" }] });
    expect(screenBody(b(), "off").action).toBe("pass");
    expect(screenBody(b(), "block").action).toBe("block");
    const body = b();
    expect(screenBody(body, "redact").action).toBe("redact");
    expect(JSON.stringify(body)).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(JSON.stringify(body)).not.toContain("jane.doe@example.com");
  });
});

describe("hiring returns a key once; messages work and are metered", () => {
  it("creating the hire returns the plaintext key once; it is stored only as a hash", async () => {
    const s = await setup();
    expect(s.key).toMatch(/^kzk_[A-Za-z0-9_-]{43}$/);
    const [row] = await ownerDb.select().from(gatewayKeys).where(eq(gatewayKeys.hireId, s.hire.id));
    expect(row!.keyHash).not.toBe(s.key);
    expect(JSON.stringify(row)).not.toContain(s.key);
    const list = await s.admin.c.get(`/v1/hires/${s.hire.id}/gateway-keys`);
    expect(JSON.stringify(list.json())).not.toContain(s.key);
    expect(list.json().keys[0].prefix).toBe(s.key.slice(0, 12));
  });

  it("Anthropic Messages: x-api-key and Bearer work, forwarded with the configured model and the upstream key", async () => {
    const s = await setup();
    seen.length = 0;
    const r = await msg(s.key);
    expect(r.statusCode).toBe(200);
    expect(r.json().content[0].text).toBe("pong");
    expect(seen[0]!.url).toBe("/v1/messages");
    expect(seen[0]!.body.model).toBe("kz-model");
    expect(seen[0]!.auth).toBe("Bearer sk-upstream-secret");
    expect(JSON.stringify(seen[0])).not.toContain(s.key);
    const r2 = await t.app.inject({ method: "POST", url: "/gateway/anthropic/v1/messages", headers: { authorization: `Bearer ${s.key}` }, payload: { max_tokens: 10, messages: [{ role: "user", content: "x" }] } });
    expect(r2.statusCode).toBe(200);
  });

  it("meters tokens and agent time to the hire and the key; writes sealed trail entries", async () => {
    const s = await setup();
    await msg(s.key, { messages: [{ role: "user", content: "refactor the parser, my pet name is Bruno" }] });
    const [h] = await ownerDb.select().from(hires).where(eq(hires.id, s.hire.id));
    expect(Number(h!.spentKes)).toBeGreaterThan(0);
    expect(Number(h!.activeSeconds)).toBeGreaterThan(0);
    const [k] = await ownerDb.select().from(gatewayKeys).where(eq(gatewayKeys.hireId, s.hire.id));
    expect(Number(k!.requestCount)).toBe(1);
    expect(Number(k!.inputTokens)).toBe(30);
    expect(Number(k!.outputTokens)).toBe(12);
    expect(k!.lastUsedAt).not.toBeNull();
    const rows = await ownerDb.execute<{ kind: string; data: any; sealed: Buffer | null }>(sql`select kind, data, sealed from agent_trail where org_id = ${s.org.id} order by seq`);
    const kinds = rows.map((r) => r.kind);
    expect(kinds).toContain("llm.request");
    expect(kinds).toContain("gateway.request");
    const llm = rows.find((r) => r.kind === "llm.request")!;
    expect(llm.sealed).not.toBeNull();
    expect(JSON.stringify(llm.data)).not.toContain("refactor the parser");
    expect(llm.sealed!.toString("utf8")).not.toContain("refactor the parser");
    const verify = await s.admin.c.get("/v1/trail/verify");
    expect(verify.statusCode).toBe(200);
    expect(verify.json().ok).toBe(true);
    void entryHash;
  });

  it("streaming Anthropic: events pass through and usage from message_start/message_delta is metered", async () => {
    const s = await setup();
    const r = await msg(s.key, { stream: true });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("text/event-stream");
    expect(r.body).toContain("message_stop");
    const [k] = await ownerDb.select().from(gatewayKeys).where(eq(gatewayKeys.hireId, s.hire.id));
    expect(Number(k!.inputTokens)).toBe(21);
    expect(Number(k!.outputTokens)).toBe(9);
  });

  it("OpenAI chat completions, streaming and models", async () => {
    const s = await setup({ policy: { allowedModels: ["gpt-x", "gpt-y"] } });
    const r = await oai(s.key);
    expect(r.statusCode).toBe(200);
    expect(r.json().choices[0].message.content).toBe("pong");
    seen.length = 0;
    const st = await oai(s.key, { stream: true });
    expect(st.body).toContain("[DONE]");
    expect(seen[0]!.body.stream_options).toEqual({ include_usage: true });
    const [k] = await ownerDb.select().from(gatewayKeys).where(eq(gatewayKeys.hireId, s.hire.id));
    expect(Number(k!.inputTokens)).toBe(25 + 17);
    const models = await t.app.inject({ method: "GET", url: "/gateway/openai/v1/models", headers: { authorization: `Bearer ${s.key}` } });
    expect(models.json().data.map((m: { id: string }) => m.id)).toEqual(["gpt-x", "gpt-y"]);
  });
});

describe("authentication, revocation, rotation", () => {
  it("rejects missing, malformed, unknown and non-kzk keys with 401 in each API's error shape", async () => {
    const s = await setup();
    expect((await msg("")).statusCode).toBe(401);
    expect((await msg("kzk_" + "a".repeat(43))).statusCode).toBe(401);
    expect((await msg("sk-ant-" + "a".repeat(40))).statusCode).toBe(401);
    expect((await msg(s.key.slice(0, -1) + (s.key.endsWith("A") ? "B" : "A"))).json().type).toBe("error");
    expect((await oai("kzk_" + "b".repeat(43))).json().error.code).toBe("invalid_key");
  });

  it("revoking a key stops it immediately; an admin can revoke a member's key", async () => {
    const s = await setup();
    expect((await msg(s.key)).statusCode).toBe(200);
    const rv = await s.admin.c.post(`/v1/hires/${s.hire.id}/gateway-keys/${s.first.id}/revoke`);
    expect(rv.statusCode).toBe(200);
    const r = await msg(s.key);
    expect(r.statusCode).toBe(401);
    // Revoke on behalf of a requester: create as admin 2, revoke as admin 1.
    const admin2 = await loggedIn(t.app, s.org.id, "admin");
    const c2 = await admin2.c.post(`/v1/hires/${s.hire.id}/gateway-keys`, { label: "ci" });
    expect(c2.statusCode).toBe(201);
    expect((await msg(c2.json().key)).statusCode).toBe(200);
    expect((await s.admin.c.post(`/v1/hires/${s.hire.id}/gateway-keys/${c2.json().gatewayKey.id}/revoke`)).statusCode).toBe(200);
    expect((await msg(c2.json().key)).statusCode).toBe(401);
  });

  it("rotation keeps the old key working for the grace window, then it expires; grace 0 revokes at once", async () => {
    const s = await setup();
    const rot = await s.admin.c.post(`/v1/hires/${s.hire.id}/gateway-keys/${s.first.id}/rotate`, { graceMinutes: 30 });
    expect(rot.statusCode).toBe(201);
    const fresh = rot.json().key as string;
    expect(fresh).not.toBe(s.key);
    expect((await msg(s.key)).statusCode).toBe(200);
    expect((await msg(fresh)).statusCode).toBe(200);
    await ownerDb.update(gatewayKeys).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(gatewayKeys.id, s.first.id));
    expect((await msg(s.key)).statusCode).toBe(401);
    const rot0 = await s.admin.c.post(`/v1/hires/${s.hire.id}/gateway-keys/${rot.json().gatewayKey.id}/rotate`, { graceMinutes: 0 });
    expect((await msg(fresh)).statusCode).toBe(401);
    expect((await msg(rot0.json().key)).statusCode).toBe(200);
  });

  it("per-key IP allowlist and rate limit", async () => {
    const s = await setup();
    await s.admin.c.patch(`/v1/hires/${s.hire.id}/gateway-keys/${s.first.id}`, { ipAllowlist: ["10.1.0.0/16"], rateLimitPerMin: 2 });
    expect((await msg(s.key, {}, {}, "192.0.2.50")).statusCode).toBe(403);
    expect((await msg(s.key, {}, {}, "10.1.4.4")).statusCode).toBe(200);
    expect((await msg(s.key, {}, {}, "10.1.4.4")).statusCode).toBe(200);
    const limited = await msg(s.key, {}, {}, "10.1.4.4");
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
    expect((await s.admin.c.patch(`/v1/hires/${s.hire.id}/gateway-keys/${s.first.id}`, { ipAllowlist: ["not-an-ip"] })).statusCode).toBe(400);
  });
});

describe("budget and org policy", () => {
  it("returns 402 once the hire's budget is used up, and 403 when paused", async () => {
    const s = await setup({ budget: 100 });
    await ownerDb.update(hires).set({ spentKes: 100 }).where(eq(hires.id, s.hire.id));
    const r = await msg(s.key);
    expect(r.statusCode).toBe(402);
    expect(r.json().error.code).toBe("budget_exhausted");
    expect((await oai(s.key)).statusCode).toBe(402);
    await ownerDb.update(hires).set({ spentKes: 0, status: "paused" }).where(eq(hires.id, s.hire.id));
    expect((await msg(s.key)).statusCode).toBe(403);
  });

  it("model allowlist, max tokens clamp, and prompt screening (block and redact)", async () => {
    const s = await setup({ policy: { allowedModels: ["claude-ok"], maxTokens: 256, screening: "block" } });
    const bad = await msg(s.key, { model: "claude-other" });
    expect(bad.statusCode).toBe(403);
    expect(bad.json().error.code).toBe("model_not_allowed");
    seen.length = 0;
    expect((await msg(s.key, { model: "claude-ok", max_tokens: 99999 })).statusCode).toBe(200);
    expect(seen[0]!.body.max_tokens).toBe(256);
    const blocked = await msg(s.key, { model: "claude-ok", messages: [{ role: "user", content: "key AKIAIOSFODNN7EXAMPLE" }] });
    expect(blocked.statusCode).toBe(400);
    expect(blocked.json().error.code).toBe("prompt_blocked");
    await s.admin.c.patch("/v1/orgs/current", { settings: { gateway: { allowedModels: ["claude-ok"], maxTokens: 256, screening: "redact" } } });
    seen.length = 0;
    expect((await msg(s.key, { model: "claude-ok", messages: [{ role: "user", content: [{ type: "text", text: "mail jane.doe@example.com now" }] }] })).statusCode).toBe(200);
    expect(JSON.stringify(seen[0]!.body)).not.toContain("jane.doe@example.com");
    const reqs = await ownerDb.select().from(gatewayRequests).where(eq(gatewayRequests.hireId, s.hire.id));
    expect(reqs.some((r) => r.screened?.startsWith("redacted"))).toBe(true);
    expect((await s.admin.c.patch("/v1/orgs/current", { settings: { gateway: { screening: "maybe" } } })).statusCode).toBe(400);
  });
});

describe("access", () => {
  it("a member who requested the hire manages their own keys; others cannot; members see no money", async () => {
    const s = await setup();
    const member = await loggedIn(t.app, s.org.id, "member");
    const stranger = await loggedIn(t.app, s.org.id, "member");
    expect((await member.c.post(`/v1/hires/${s.hire.id}/gateway-keys`, {})).statusCode).toBe(403);
    // Make `member` the requester of this hire.
    const rq = await member.c.post("/v1/hire-requests", { templateId: s.tpl.id, reason: "I need an IDE agent for the parser rewrite", hoursPerMonth: 20 });
    expect(rq.statusCode).toBe(201);
    expect((await s.admin.c.post(`/v1/hire-requests/${rq.json().request.id}/approve`, {})).statusCode).toBe(200);
    const hire2 = (await ownerDb.select().from(hires).where(and(eq(hires.orgId, s.org.id), eq(hires.templateId, s.tpl.id)))).find((h) => h.id !== s.hire.id)!;
    const k = await member.c.post(`/v1/hires/${hire2.id}/gateway-keys`, { label: "laptop" });
    expect(k.statusCode).toBe(201);
    expect((await stranger.c.post(`/v1/hires/${hire2.id}/gateway-keys`, {})).statusCode).toBe(403);
    expect((await msg(k.json().key)).statusCode).toBe(200);
    const list = await member.c.get(`/v1/hires/${hire2.id}/gateway-keys`);
    expect(list.statusCode).toBe(200);
    expect(JSON.stringify(list.json())).not.toMatch(/kes|cost|charge|spend/i);
    expect((await member.c.get("/v1/gateway/keys")).statusCode).toBe(403);
    expect((await s.admin.c.get("/v1/gateway/keys")).json().keys.length).toBeGreaterThanOrEqual(2);
  });

  it("a non-gateway agent has no keys", async () => {
    const org = await createOrg();
    const tpl = await createTemplate();
    const admin = await loggedIn(t.app, org.id, "admin");
    const hire = (await admin.c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json();
    expect(hire.gatewayKey).toBeUndefined();
    expect((await admin.c.post(`/v1/hires/${hire.hire.id}/gateway-keys`, {})).statusCode).toBe(400);
  });
});

describe("keys never leak", () => {
  it("plaintext keys appear in no audit row, trail row, run event or API listing", async () => {
    const s = await setup();
    const rot = await s.admin.c.post(`/v1/hires/${s.hire.id}/gateway-keys/${s.first.id}/rotate`, { graceMinutes: 5 });
    const keys = [s.key, rot.json().key as string];
    for (const k of keys) { await msg(k); await oai(k); await msg(k, { stream: true }); await msg(k, { messages: [] }); }
    await new Promise((r) => setTimeout(r, 300));
    const dump = JSON.stringify([
      await ownerDb.select().from(auditLogs).where(eq(auditLogs.orgId, s.org.id)),
      (await ownerDb.execute(sql`select kind, summary, data, encode(sealed, 'escape') as sealed from agent_trail where org_id = ${s.org.id}`)),
      await ownerDb.select().from(runEvents).where(eq(runEvents.orgId, s.org.id)),
      await ownerDb.select().from(gatewayRequests).where(eq(gatewayRequests.orgId, s.org.id)),
      (await s.admin.c.get(`/v1/hires/${s.hire.id}/gateway-keys`)).json(),
      (await s.admin.c.get("/v1/gateway/keys")).json(),
      (await s.admin.c.get(`/v1/hires/${s.hire.id}`)).json(),
    ]);
    for (const k of keys) { expect(dump).not.toContain(k); expect(dump).not.toContain(k.slice(4)); }
    const audits = await ownerDb.select().from(auditLogs).where(eq(auditLogs.orgId, s.org.id));
    expect(audits.map((a) => a.action)).toEqual(expect.arrayContaining(["hires.create", "gateway.key.rotate"]));
  });
});

describe("organisation default IP allowlist and the admin key overview", () => {
  it("new keys inherit the policy's default allowlist; explicit lists win; bad entries are rejected", async () => {
    const s = await setup();
    expect((await s.admin.c.patch("/v1/orgs/current", { settings: { gateway: { defaultIpAllowlist: ["nope"] } } })).statusCode).toBe(400);
    expect((await s.admin.c.patch("/v1/orgs/current", { settings: { gateway: { defaultIpAllowlist: ["10.1.0.0/16"] } } })).statusCode).toBe(200);
    const inherited = await s.admin.c.post(`/v1/hires/${s.hire.id}/gateway-keys`, { label: "a" });
    expect(inherited.json().gatewayKey.ipAllowlist).toEqual(["10.1.0.0/16"]);
    const explicit = await s.admin.c.post(`/v1/hires/${s.hire.id}/gateway-keys`, { label: "b", ipAllowlist: ["192.0.2.1"] });
    expect(explicit.json().gatewayKey.ipAllowlist).toEqual(["192.0.2.1"]);
    expect((await msg(inherited.json().key, {}, {}, "10.2.3.4")).statusCode).toBe(403);
    expect((await msg(inherited.json().key, {}, {}, "10.1.3.4")).statusCode).toBe(200);
  });
  it("the overview lists every key with its hire and owner, without secrets, for admins only", async () => {
    const s = await setup();
    const member = await loggedIn(t.app, s.org.id, "member");
    expect((await member.c.get("/v1/gateway/keys")).statusCode).toBe(403);
    const r = await s.admin.c.get("/v1/gateway/keys");
    expect(r.statusCode).toBe(200);
    expect(r.json().keys[0]).toMatchObject({ hireName: expect.any(String), prefix: s.key.slice(0, 12) });
    expect(JSON.stringify(r.json())).not.toContain(s.key);
  });
});
