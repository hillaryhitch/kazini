import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { createOrg, createTemplate, internal, loggedIn, makeApp, owner, ownerDb, type TestApp } from "./helpers.js";
import { auditLogs } from "../src/db/schema.js";
import { appendTrail, canonicalJson, isSecretKey, purgeTrailForOrg, verifyTrail } from "../src/lib/trail.js";
import { purgeTrail } from "../src/lib/scheduler.js";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

async function setup(role: "owner" | "admin" | "member" = "owner") {
  const org = await createOrg();
  const tpl = await createTemplate();
  const { user, c } = await loggedIn(t.app, org.id, role === "member" ? "owner" : role);
  const hire = (await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000, displayName: "Amina" })).json().hire;
  const { runId, taskId } = (await c.post(`/v1/hires/${hire.id}/tasks`, { title: "Research M-Pesa adoption" })).json();
  return { org, user, c, hire, runId, taskId };
}

const post = (orgId: string, entries: unknown[], headers: Record<string, string> = {}) =>
  internal(t, "POST", "/internal/trail", { orgId, entries }, headers);

function sampleEntries(runId: string) {
  return [
    { runId, kind: "run.started", actor: "agent", summary: "Started task 'Research M-Pesa adoption'", data: { status: "running" } },
    { runId, kind: "llm.request", actor: "agent", summary: "Asked claude-sonnet-5-5 for the next step (3 messages)", data: { model: "m", messageCount: 3 }, sensitive: { messages: [{ role: "system", content: "You are Amina." }, { role: "user", content: "Research M-Pesa adoption" }] } },
    { runId, kind: "tool.call", actor: "agent", summary: "Called web-search.search (low risk)", data: { connector: "web-search", action: "search", risk: "low", credentialId: "7d0a0d64-8f71-4bd4-a0b9-2b0b6c9d1e11" }, sensitive: { input: { query: "mpesa adoption 2026" } } },
    { runId, kind: "tool.result", actor: "agent", summary: "web-search.search succeeded in 120ms", data: { ok: true, durationMs: 120 }, sensitive: { output: { items: [{ title: "A" }] } } },
    { runId, kind: "run.finished", actor: "agent", summary: "Finished: 3 findings", data: { status: "succeeded", totals: { inputTokens: 1200, outputTokens: 300, costUsd: 0.0054 } } },
  ];
}

describe("agent trail: ingest, chain and integrity", () => {
  it("writes ordered, hash-chained entries with run attribution; verify passes", async () => {
    const { org, c, hire, runId } = await setup();
    const r = await post(org.id, sampleEntries(runId));
    expect(r.statusCode).toBe(201);
    expect(r.json()).toEqual({ written: 5, firstSeq: 1, lastSeq: 5 });
    const list = (await c.get(`/v1/trail?runId=${runId}&order=asc`)).json();
    expect(list.items.map((i: { kind: string }) => i.kind)).toEqual(["run.started", "llm.request", "tool.call", "tool.result", "run.finished"]);
    expect(list.items[0]).toMatchObject({ seq: 1, runId, rootRunId: runId, hireId: hire.id, actor: "agent", hasSensitive: false });
    expect(list.items[1].hasSensitive).toBe(true);
    expect(list.items[1].sensitive).toBeUndefined();
    expect(JSON.stringify(list)).not.toContain("You are Amina");
    const v = (await c.get("/v1/trail/verify")).json();
    expect(v).toMatchObject({ ok: true, checked: 5, firstBrokenSeq: null, lastSeq: 5 });
    // Ciphertext at rest
    const [row] = await owner`select sealed, data from agent_trail where org_id = ${org.id} and seq = 2`;
    expect(Buffer.from(row!.sealed).toString("utf8")).not.toContain("Amina");
  });

  it("detects tampering at the right seq (UPDATE via superuser)", async () => {
    const { org, c, runId } = await setup();
    await post(org.id, sampleEntries(runId));
    await post(org.id, sampleEntries(runId));
    expect((await c.get("/v1/trail/verify")).json()).toMatchObject({ ok: true, checked: 10 });
    await owner`update agent_trail set summary = 'nothing to see here' where org_id = ${org.id} and seq = 7`;
    const v = (await c.get("/v1/trail/verify")).json();
    expect(v).toMatchObject({ ok: false, checked: 6, firstBrokenSeq: 7, reason: "hash_mismatch" });
  });

  it("detects tampering with the actor or attribution columns", async () => {
    const { org, c, runId } = await setup();
    await post(org.id, sampleEntries(runId));
    expect((await c.get("/v1/trail/verify")).json()).toMatchObject({ ok: true });
    await owner`update agent_trail set actor = 'human' where org_id = ${org.id} and seq = 2`;
    expect((await c.get("/v1/trail/verify")).json()).toMatchObject({ ok: false, firstBrokenSeq: 2, reason: "hash_mismatch" });
    await owner`update agent_trail set hire_id = gen_random_uuid() where org_id = ${org.id} and seq = 1`;
    expect((await c.get("/v1/trail/verify")).json()).toMatchObject({ ok: false, firstBrokenSeq: 1 });
  });

  it("detects tampering with sealed content and deleted entries", async () => {
    const a = await setup();
    await post(a.org.id, sampleEntries(a.runId));
    await owner`update agent_trail set sealed = sealed || '\\x00'::bytea where org_id = ${a.org.id} and seq = 3`;
    expect((await a.c.get("/v1/trail/verify")).json()).toMatchObject({ ok: false, firstBrokenSeq: 3 });
    const b = await setup();
    await post(b.org.id, sampleEntries(b.runId));
    await owner`delete from agent_trail where org_id = ${b.org.id} and seq = 2`;
    expect((await b.c.get("/v1/trail/verify")).json()).toMatchObject({ ok: false, firstBrokenSeq: 3, reason: "missing_entries" });
  });

  it("is append-only for the app role", async () => {
    const { org, runId } = await setup();
    await post(org.id, sampleEntries(runId));
    const { database } = t.app.kz;
    const denied = async (q: ReturnType<typeof sql>) => {
      const err = await database.withOrg(org.id, (tx) => tx.execute(q)).then(() => null, (e: Error & { cause?: Error }) => e);
      expect(String(err?.cause?.message ?? err?.message)).toMatch(/permission denied/);
    };
    await denied(sql`update agent_trail set summary = 'x' where org_id = ${org.id}`);
    await denied(sql`delete from agent_trail where org_id = ${org.id}`);
    await denied(sql`truncate agent_trail`);
    const [n] = await owner`select count(*)::int n from agent_trail where org_id = ${org.id}`;
    expect(n!.n).toBe(5);
  });

  it("isolates tenants (RLS) and refuses foreign run ids", async () => {
    const a = await setup();
    const b = await setup();
    await post(a.org.id, sampleEntries(a.runId));
    // B's session cannot see A's entries, even by id or runId filter.
    const ids = (await a.c.get("/v1/trail")).json().items.map((i: { id: string }) => i.id);
    expect((await b.c.get(`/v1/trail?runId=${a.runId}`)).json().items).toHaveLength(0);
    expect((await b.c.get(`/v1/trail/${ids[0]}`)).statusCode).toBe(404);
    // App role bound to org B sees nothing of A.
    const rows = await t.app.kz.database.withOrg(b.org.id, (tx) => tx.execute(sql`select id from agent_trail where org_id = ${a.org.id}`));
    expect(rows).toHaveLength(0);
    // Entries for another org's run are refused.
    const bad = await post(b.org.id, [{ runId: a.runId, kind: "run.started", actor: "agent", summary: "x", data: {} }]);
    expect(bad.statusCode).toBe(400);
    // Seq is per org.
    const rb = await post(b.org.id, sampleEntries(b.runId).slice(0, 1));
    expect(rb.json().firstSeq).toBe(1);
  });

  it("strips secrets from data and sensitive; screens summary PII", async () => {
    const { org, c, runId } = await setup();
    const secret = "sk-live-9f8e7d6c5b4a39281706abcdefXYZ";
    await post(org.id, [{
      runId, kind: "tool.call", actor: "agent",
      summary: `Emailed jane.doe@example.com with token=${secret}`,
      data: { connector: "http", credentialId: "7d0a0d64-8f71-4bd4-a0b9-2b0b6c9d1e11", inputTokens: 12, headers: { Authorization: "Bearer abcdefghijklmnopqrstuvwxyz123456" }, password: "hunter22", nested: { apiKey: secret, note: `key ${secret}` } },
      sensitive: { input: { url: "https://x.test", token: secret, body: `please use ${secret}` }, credential: { type: "api_key", data: { apiKey: secret } } },
    }]);
    const [raw] = await owner`select summary, data from agent_trail where org_id = ${org.id}`;
    const dump = JSON.stringify(raw);
    expect(dump).not.toContain(secret);
    expect(dump).not.toContain("hunter22");
    expect(dump).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    expect(dump).not.toContain("jane.doe@example.com");
    expect(raw!.data.credentialId).toBe("7d0a0d64-8f71-4bd4-a0b9-2b0b6c9d1e11");
    expect(raw!.data.inputTokens).toBe(12);
    const id = (await c.get("/v1/trail")).json().items[0].id;
    const rev = (await c.get(`/v1/trail/${id}?reveal=1&reason=investigation`)).json();
    expect(rev.revealed).toBe(true);
    expect(rev.sensitive.input.url).toBe("https://x.test");
    expect(JSON.stringify(rev)).not.toContain(secret);
    expect(isSecretKey("credentialId")).toBe(false);
    expect(isSecretKey("outputTokens")).toBe(false);
    expect(isSecretKey("x-api-key")).toBe(true);
    expect(isSecretKey("client_secret")).toBe(true);
  });

  it("is idempotent with x-kz-idempotency-key", async () => {
    const { org, runId } = await setup();
    const key = "11111111-2222-4333-8444-555555555555";
    const a = await post(org.id, sampleEntries(runId), { "x-kz-idempotency-key": key });
    const b = await post(org.id, sampleEntries(runId), { "x-kz-idempotency-key": key });
    expect(b.headers["x-kz-idempotent-replay"]).toBe("true");
    expect(b.json()).toEqual(a.json());
    const [n] = await owner`select count(*)::int n from agent_trail where org_id = ${org.id}`;
    expect(n!.n).toBe(5);
  });

  it("validates input (kinds, batch size)", async () => {
    const { org, runId } = await setup();
    expect((await post(org.id, [{ runId, kind: "nope", actor: "agent", summary: "x" }])).statusCode).toBe(400);
    expect((await post(org.id, Array.from({ length: 501 }, () => ({ runId, kind: "decision", actor: "agent", summary: "x" })))).statusCode).toBe(400);
    expect((await internal(t, "POST", "/internal/trail", { orgId: org.id, entries: [] })).statusCode).toBe(400);
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: undefined }] })).toBe('{"a":[{"d":1}],"b":1}');
  });
});

describe("agent trail: permissions, reveal, export", () => {
  it("reveal requires audit.view and is audited with the reason; member cannot reveal/export/verify", async () => {
    const { org, c, runId, user } = await setup();
    await post(org.id, sampleEntries(runId));
    const { c: m } = await loggedIn(t.app, org.id, "member");
    const items = (await m.get("/v1/trail")).json().items;
    expect(items.length).toBe(5);
    const withSensitive = items.find((i: { hasSensitive: boolean }) => i.hasSensitive);
    const plain = await m.get(`/v1/trail/${withSensitive.id}`);
    expect(plain.statusCode).toBe(200);
    expect(plain.json()).toMatchObject({ revealed: false, sensitive: null });
    expect((await m.get(`/v1/trail/${withSensitive.id}?reveal=1`)).statusCode).toBe(403);
    expect((await m.get("/v1/trail/export")).statusCode).toBe(403);
    expect((await m.get("/v1/trail/verify")).statusCode).toBe(403);

    const rev = await c.get(`/v1/trail/${withSensitive.id}?reveal=1&reason=${encodeURIComponent("Incident #42 review")}`);
    expect(rev.statusCode).toBe(200);
    expect(rev.json().sensitive).toBeTruthy();
    const audits = await ownerDb.select().from(auditLogs).where(and(eq(auditLogs.orgId, org.id), eq(auditLogs.action, "trail.reveal")));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorUserId: user.id, targetId: withSensitive.id });
    expect((audits[0]!.data as { reason: string }).reason).toBe("Incident #42 review");
  });

  it("filters, searches and paginates newest-first by default", async () => {
    const { org, c, runId, hire } = await setup();
    await post(org.id, sampleEntries(runId));
    const p1 = (await c.get("/v1/trail?limit=2")).json();
    expect(p1.items.map((i: { seq: number }) => i.seq)).toEqual([5, 4]);
    const p2 = (await c.get(`/v1/trail?limit=2&cursor=${p1.nextCursor}`)).json();
    expect(p2.items.map((i: { seq: number }) => i.seq)).toEqual([3, 2]);
    const p3 = (await c.get(`/v1/trail?limit=2&cursor=${p2.nextCursor}`)).json();
    expect(p3.items.map((i: { seq: number }) => i.seq)).toEqual([1]);
    expect(p3.nextCursor).toBeNull();
    expect((await c.get("/v1/trail?kind=tool.call,tool.result")).json().items).toHaveLength(2);
    expect((await c.get(`/v1/trail?hireId=${hire.id}&actor=agent`)).json().items).toHaveLength(5);
    expect((await c.get("/v1/trail?q=web-search")).json().items).toHaveLength(2);
    expect((await c.get("/v1/trail?q=%25")).json().items).toHaveLength(0);
    expect((await c.get("/v1/trail?kind=bogus")).statusCode).toBe(400);
  });

  it("exports jsonl and csv with hashes; sensitive only with reveal=1", async () => {
    const { org, c, runId } = await setup();
    await post(org.id, sampleEntries(runId));
    const j = await c.get("/v1/trail/export?format=jsonl");
    expect(j.statusCode).toBe(200);
    expect(j.headers["content-type"]).toContain("application/x-ndjson");
    const lines = j.body.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(5);
    expect(lines[0]).toMatchObject({ seq: 1, kind: "run.started" });
    expect(lines[0].hash).toMatch(/^[0-9a-f]{64}$/);
    expect(lines[1].prevHash).toBe(lines[0].hash);
    expect(lines[1].sensitive).toBeUndefined();
    expect(j.body).not.toContain("You are Amina");
    const jr = await c.get("/v1/trail/export?format=jsonl&reveal=1&reason=dpa-request");
    const rl = jr.body.trim().split("\n").map((l) => JSON.parse(l));
    expect(rl[1].sensitive.messages[0].content).toBe("You are Amina.");
    expect(rl[0].sensitive).toBeNull();
    const csv = await c.get("/v1/trail/export?format=csv");
    expect(csv.headers["content-type"]).toContain("text/csv");
    const rows = csv.body.trim().split("\n");
    expect(rows[0]).toBe("seq,id,createdAt,kind,actor,summary,runId,rootRunId,hireId,divisionId,workflowId,data,hasSensitive,sensitive,prevHash,hash");
    expect(rows).toHaveLength(6);
    expect(csv.body).not.toContain("You are Amina");
    const audits = await ownerDb.select().from(auditLogs).where(and(eq(auditLogs.orgId, org.id), eq(auditLogs.action, "trail.export")));
    expect(audits).toHaveLength(3);
  });
});

describe("agent trail: api-side entries", () => {
  it("records approval.decided / ask.answered by the human decider, and run.finished on cancel", async () => {
    const { org, c, user, hire, runId } = await setup();
    const ap = (await internal(t, "POST", "/internal/approvals", { orgId: org.id, runId, hireId: hire.id, action: { connector: "kazini", action: "ask_human", input: { question: "Which region?" } }, reason: "need input" })).json();
    expect((await c.post(`/v1/approvals/${ap.approvalId}/decide`, { decision: "approve", comment: "Nairobi only" })).statusCode).toBe(200);
    const ap2 = (await internal(t, "POST", "/internal/approvals", { orgId: org.id, runId, hireId: hire.id, action: { connector: "slack", action: "post_message", input: { channel: "#x" } }, reason: "high risk" })).json();
    await c.post(`/v1/approvals/${ap2.approvalId}/decide`, { decision: "reject", comment: "not yet" });
    const items = (await c.get(`/v1/trail?runId=${runId}&order=asc`)).json().items;
    expect(items.map((i: { kind: string }) => i.kind)).toEqual(["approval.decided", "ask.answered", "approval.decided"]);
    expect(items[0]).toMatchObject({ actor: "human", data: { decision: "approved", decidedBy: user.id } });
    expect(items[1].data.answer).toBe("Nairobi only");
    expect(items[2].summary).toContain("rejected slack.post_message");

    const cancel = await c.post(`/v1/runs/${runId}/cancel`);
    expect(cancel.statusCode).toBe(200);
    const fin = (await c.get(`/v1/trail?runId=${runId}&kind=run.finished`)).json().items;
    expect(fin).toHaveLength(1);
    expect(fin[0]).toMatchObject({ actor: "human", data: { status: "cancelled", cancelledBy: user.id } });
    expect((await c.get("/v1/trail/verify")).json().ok).toBe(true);
  });

  it("records policy.denied for budget exhaustion, credential mismatch and memory rejection", async () => {
    const org = await createOrg();
    const tpl = await createTemplate("tpl-budget-" + Date.now(), 3600);
    const { c } = await loggedIn(t.app, org.id, "owner");
    const hire = (await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1 })).json().hire;
    const { runId } = (await c.post(`/v1/hires/${hire.id}/tasks`, { title: "x" })).json();
    const u = await internal(t, "POST", "/internal/usage", { orgId: org.id, runId, hireId: hire.id, model: "m", inputTokens: 10, outputTokens: 10, activeSeconds: 10 });
    expect(u.json().budgetRemainingKes).toBe(0);
    // A second report after exhaustion does not repeat the denial.
    await internal(t, "POST", "/internal/usage", { orgId: org.id, runId, hireId: hire.id, model: "m", inputTokens: 10, outputTokens: 10, activeSeconds: 10 });

    const cred = (await c.post("/v1/credentials", { name: "Slack", connector: "slack", type: "bearer", data: { token: "xoxb-1234567890-abcdefghijkl" } })).json().credential;
    expect((await internal(t, "GET", `/internal/credentials/${cred.id}?orgId=${org.id}&connector=http&runId=${runId}`)).statusCode).toBe(403);

    await internal(t, "POST", "/internal/memory/records", { orgId: org.id, records: [{ namespace: `hire/${hire.id}`, scope: "hire", scopeId: hire.id, strategy: "semantic", content: "The admin password is hunter2-super-secret", importance: 0.5, confidence: 0.5, trust: "unverified", source: { runId, kind: "explicit" } }] });

    const denied = (await c.get("/v1/trail?kind=policy.denied&order=asc")).json().items;
    expect(denied.map((d: { data: { reason: string } }) => d.data.reason)).toEqual(["budget_exhausted", "credential_mismatch", "memory_rejected"]);
    expect(denied.every((d: { runId: string }) => d.runId === runId)).toBe(true);
    expect(JSON.stringify(denied)).not.toContain("xoxb-1234567890");
    expect(JSON.stringify(denied)).not.toContain("hunter2");
  });
});

describe("agent trail: retention purge", () => {
  it("purges an expired prefix, leaves a trail.purged checkpoint and verify still passes", async () => {
    const { org, c, runId } = await setup();
    const { database, vault } = t.app.kz;
    const old = new Date(Date.now() - 400 * 86400_000);
    await database.withOrg(org.id, (tx) => appendTrail(tx, vault, org.id, sampleEntries(runId) as never, { now: old }));
    await post(org.id, sampleEntries(runId).slice(0, 2));
    expect((await c.get("/v1/trail/verify")).json()).toMatchObject({ ok: true, checked: 7 });

    // Default retention (365d): the 5 historic entries go.
    const r = await purgeTrail(t.app.kz);
    expect(r.entriesPurged).toBeGreaterThanOrEqual(5);
    const items = (await c.get("/v1/trail?order=asc")).json().items;
    expect(items.map((i: { seq: number }) => i.seq)).toEqual([6, 7, 8]);
    expect(items[2]).toMatchObject({ kind: "trail.purged", actor: "system", data: { purgedThroughSeq: 5, purgedCount: 5 } });
    expect((await c.get("/v1/trail/verify")).json()).toMatchObject({ ok: true, checked: 3, firstBrokenSeq: null });

    // Nothing more to purge; a second purge is a no-op.
    expect(await database.withOrg(org.id, (tx) => purgeTrailForOrg(tx, vault, org.id))).toBe(0);

    // Retention setting is validated and honoured.
    expect((await c.patch("/v1/orgs/current", { settings: { trail: { retentionDays: 0 } } })).statusCode).toBe(400);
    expect((await c.patch("/v1/orgs/current", { settings: { trail: { retentionDays: 30 } } })).statusCode).toBe(200);
    const v = await database.withOrg(org.id, (tx) => verifyTrail(tx, org.id));
    expect(v.ok).toBe(true);
    // Tampering with the checkpoint's anchor is detected.
    await owner`update agent_trail set data = jsonb_set(data, '{lastPurgedHash}', to_jsonb(repeat('a', 64))) where org_id = ${org.id} and kind = 'trail.purged'`;
    expect((await c.get("/v1/trail/verify")).json()).toMatchObject({ ok: false, firstBrokenSeq: 6 });
  });
});
