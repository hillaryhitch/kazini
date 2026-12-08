import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createOrg, createTemplate, internal, loggedIn, makeApp, ownerDb, type TestApp } from "./helpers.js";
import { runs } from "../src/db/schema.js";
import { publishIssues } from "../src/lib/workflow-validate.js";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

const node = (id: string, type: string, config: Record<string, unknown> = {}) => ({ id, type, name: id, position: { x: 0, y: 0 }, config });

describe("workflows", () => {
  it("validates graphs (schema + publish rules)", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id, "owner");
    const bad = await c.post("/v1/workflows", { name: "w", graph: { nodes: [node("a", "trigger.manual")], edges: [{ id: "e", source: "a", target: "ghost" }] } });
    expect(bad.statusCode).toBe(400);
    const twoTriggers = await c.post("/v1/workflows", { name: "w", graph: { nodes: [node("a", "trigger.manual"), node("b", "trigger.webhook")], edges: [] } });
    expect(twoTriggers.statusCode).toBe(400);
    const badType = await c.post("/v1/workflows", { name: "w", graph: { nodes: [node("a", "evil.exec")], edges: [] } });
    expect(badType.statusCode).toBe(400);

    const cyc = { nodes: [node("t", "trigger.manual"), node("a", "data.set"), node("b", "data.set")], edges: [
      { id: "1", source: "t", target: "a" }, { id: "2", source: "a", target: "b" }, { id: "3", source: "b", target: "a" }] };
    expect(publishIssues(cyc as never).some((i) => i.includes("cycle"))).toBe(true);
    const loop = { nodes: [node("t", "trigger.manual"), node("l", "logic.loop"), node("b", "data.set")], edges: [
      { id: "1", source: "t", target: "l" }, { id: "2", source: "l", target: "b", sourceHandle: "loop" }, { id: "3", source: "b", target: "l" }] };
    expect(publishIssues(loop as never)).toEqual([]);

    const w = (await c.post("/v1/workflows", { name: "w", graph: { nodes: [node("t", "trigger.manual"), node("ag", "ai.agent", { hireId: "00000000-0000-4000-8000-000000000000", prompt: "x" })], edges: [{ id: "1", source: "t", target: "ag" }] } })).json().workflow;
    const pub = await c.post(`/v1/workflows/${w.id}/publish`);
    expect(pub.statusCode).toBe(422);
    expect(JSON.stringify(pub.json().error.details)).toContain("unknown hire");
    const run = await c.post(`/v1/workflows/${w.id}/run`, { input: {} });
    expect(run.statusCode).toBe(409); // never published
  });

  it("publishes versions, runs, and triggers via webhook with a secret", async () => {
    const org = await createOrg();
    const tpl = await createTemplate();
    const { c } = await loggedIn(t.app, org.id, "owner");
    const hire = (await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    const graph = { nodes: [node("t", "trigger.webhook"), node("ag", "ai.agent", { hireId: hire.id, prompt: "Summarise {{ $trigger.body.text }}" }), node("ap", "human.approval")],
      edges: [{ id: "1", source: "t", target: "ag" }, { id: "2", source: "ag", target: "ap" }] };
    const w = (await c.post("/v1/workflows", { name: "hook", graph })).json().workflow;
    const pub = await c.post(`/v1/workflows/${w.id}/publish`);
    expect(pub.statusCode).toBe(200);
    expect(pub.json().version).toBe(1);
    const { path, secret } = pub.json().webhook;
    expect(secret).toBeTruthy();
    const again = (await c.post(`/v1/workflows/${w.id}/publish`)).json();
    expect(again.version).toBe(2);
    expect(again.webhook.secret).toBeUndefined(); // secret shown once

    const denied = await t.app.inject({ method: "POST", url: path, payload: { text: "hi" }, headers: { "x-kz-webhook-secret": "wrong" } });
    expect(denied.statusCode).toBe(401);
    const ok = await t.app.inject({ method: "POST", url: path, payload: { text: "hi" }, headers: { "x-kz-webhook-secret": secret, authorization: "Bearer leak", cookie: "a=b" } });
    expect(ok.statusCode).toBe(202);
    const job = t.enqueuer.jobs.find((j) => j.jobId === ok.json().runId)!;
    expect(job.queue).toBe("workflow-run");
    const data = job.data as { version: number; input: { body: { text: string }; headers: Record<string, string> } };
    expect(data.version).toBe(2);
    expect(data.input.body.text).toBe("hi");
    expect(data.input.headers.authorization).toBeUndefined();
    expect(data.input.headers.cookie).toBeUndefined();

    const ctx = (await internal(t, "GET", `/internal/runs/${ok.json().runId}/context`)).json();
    expect(ctx.workflow.version).toBe(2);
    expect(ctx.workflow.graph.nodes).toHaveLength(3);
    expect(ctx.memory.namespaces).toContain(`workflow/${w.id}`);
  });
});

describe("step settings are validated and never carry secrets", () => {
  it("rejects unsafe or out-of-range settings on save", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id, "owner");
    const save = (n: ReturnType<typeof node>) => c.post("/v1/workflows", { name: "w", graph: { nodes: [node("t", "trigger.manual"), n], edges: [{ id: "e", source: "t", target: n.id }] } });
    const hire = "00000000-0000-4000-8000-000000000000";
    expect((await save(node("a", "ai.agent", { hireId: hire, prompt: "x", token: "sk-live-123" }))).statusCode).toBe(400);
    expect((await save(node("a", "connector.action", { connector: "slack", action: "post_message", input: { password: "hunter2" } }))).statusCode).toBe(400);
    expect((await save(node("a", "ai.agent", { hireId: hire, prompt: "x", maxMinutes: 0 }))).statusCode).toBe(400);
    expect((await save(node("a", "ai.agent", { hireId: hire, prompt: "x", maxMinutes: 9999 }))).statusCode).toBe(400);
    expect((await save(node("a", "ai.agent", { hireId: hire, prompt: "x", passInput: "yes" }))).statusCode).toBe(400);
    expect((await save(node("a", "human.approval", { approvers: "everyone" }))).statusCode).toBe(400);
    expect((await save(node("a", "logic.if", { condition: { left: "{{ $json.a }}", operator: "drop table" } }))).statusCode).toBe(400);
    expect((await save(node("a", "code.js", { code: "return 1", timeoutMs: 999999 }))).statusCode).toBe(400);
    const ok = await save(node("a", "ai.agent", { hireId: hire, prompt: "x", maxMinutes: 30, passInput: true }));
    expect(ok.statusCode).toBe(201);
    const issues = (await save(node("a", "ai.agent", { hireId: hire, prompt: "x", token: "t" }))).json().error.details.issues;
    expect(JSON.stringify(issues)).toContain("vault");
  });
  it("validates schedule and manual-input settings", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id, "owner");
    const post = (trigger: ReturnType<typeof node>) => c.post("/v1/workflows", { name: "w", graph: { nodes: [trigger, node("o", "output")], edges: [{ id: "e", source: trigger.id, target: "o" }] } });
    expect((await post(node("t", "trigger.schedule", { cron: "0 7 * * 1-5", timezone: "Africa/Nairobi" }))).statusCode).toBe(201);
    expect((await post(node("t", "trigger.schedule", { cron: "every day" }))).statusCode).toBe(400);
    expect((await post(node("t", "trigger.schedule", { cron: "0 7 * * *", timezone: "Mars/Olympus" }))).statusCode).toBe(400);
    expect((await post(node("t", "trigger.manual", { inputs: [{ key: "invoiceNo", label: "Invoice number", type: "text" }] }))).statusCode).toBe(201);
    expect((await post(node("t", "trigger.manual", { inputs: [{ key: "Bad Key", type: "text" }] }))).statusCode).toBe(400);
    expect((await post(node("t", "trigger.manual", { inputs: [{ key: "a", type: "text" }, { key: "a", type: "text" }] }))).statusCode).toBe(400);
  });
});

describe("email trigger", () => {
  it("starts a run for each mail that passes the filters, with the same secret as the webhook", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id, "owner");
    const graph = { nodes: [node("t", "trigger.email", { fromContains: "@bank.example", subjectContains: "invoice" }), node("o", "output")], edges: [{ id: "1", source: "t", target: "o" }] };
    const w = (await c.post("/v1/workflows", { name: "mail", graph })).json().workflow;
    const pub = (await c.post(`/v1/workflows/${w.id}/publish`)).json();
    expect(pub.webhook.path).toMatch(/^\/v1\/hooks\/[\w-]+\/email$/);
    const hdr = { "x-kz-webhook-secret": pub.webhook.secret };
    expect((await t.app.inject({ method: "POST", url: pub.webhook.path, payload: { subject: "invoice 7" }, headers: { "x-kz-webhook-secret": "nope" } })).statusCode).toBe(401);
    const ok = await t.app.inject({ method: "POST", url: pub.webhook.path, headers: hdr, payload: { from: { email: "ap@bank.example", name: "AP" }, to: ["ops@kazini.example"], subject: "Invoice 7 attached", text: "See attached." } });
    expect(ok.statusCode).toBe(202);
    const job = t.enqueuer.jobs.find((j) => j.jobId === ok.json().runId)!;
    expect((job.data as { input: { email: Record<string, unknown> } }).input.email).toMatchObject({ from: "ap@bank.example", to: ["ops@kazini.example"], subject: "Invoice 7 attached", text: "See attached." });
    const skipped = await t.app.inject({ method: "POST", url: pub.webhook.path, headers: hdr, payload: { from: "spam@elsewhere.example", subject: "invoice" } });
    expect(skipped.statusCode).toBe(202);
    expect(skipped.json()).toEqual({ ignored: true });
    const skipped2 = await t.app.inject({ method: "POST", url: pub.webhook.path, headers: hdr, payload: { from: "ap@bank.example", subject: "lunch" } });
    expect(skipped2.json()).toEqual({ ignored: true });
  });
  it("refuses mail for a workflow that does not start from email", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id, "owner");
    const w = (await c.post("/v1/workflows", { name: "hook", graph: { nodes: [node("t", "trigger.webhook"), node("o", "output")], edges: [{ id: "1", source: "t", target: "o" }] } })).json().workflow;
    const pub = (await c.post(`/v1/workflows/${w.id}/publish`)).json();
    const r = await t.app.inject({ method: "POST", url: `${pub.webhook.path}/email`, headers: { "x-kz-webhook-secret": pub.webhook.secret }, payload: { subject: "x" } });
    expect(r.statusCode).toBe(409);
  });
});

describe("runs, approvals and internal lifecycle", () => {
  it("approval decision re-enqueues with resume; terminal runs never change status", async () => {
    const org = await createOrg();
    const tpl = await createTemplate();
    const { c } = await loggedIn(t.app, org.id, "owner");
    const hire = (await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    const { runId, taskId } = (await c.post(`/v1/hires/${hire.id}/tasks`, { title: "Send it" })).json();

    const ctx = (await internal(t, "GET", `/internal/runs/${runId}/context`)).json();
    expect(ctx.hire.systemPrompt).toContain("test agent");
    expect(ctx.hire.budgetRemainingKes).toBe(1000);
    expect(ctx.task.id).toBe(taskId);
    expect(ctx.org.markupPct).toBe(0);
    expect(ctx.memory.namespaces).toEqual([`hire/${hire.id}`, `org/${org.id}`, expect.stringMatching(/^user\//)]);

    expect((await internal(t, "PATCH", `/internal/runs/${runId}`, { status: "running" })).json().run.status).toBe("running");
    const ev = await internal(t, "POST", `/internal/runs/${runId}/events`, { events: [{ type: "log", data: { m: 1 } }, { type: "memory_retrieved", data: { ids: [] } }] });
    expect(ev.json().lastSeq).toBe(2);
    const ap = await internal(t, "POST", "/internal/approvals", { orgId: org.id, runId, hireId: hire.id, action: { connector: "kazini", action: "ask_human", input: { question: "Which channel?" } }, reason: "need input" });
    expect(ap.statusCode).toBe(201);
    await internal(t, "PATCH", `/internal/runs/${runId}`, { status: "waiting_approval" });
    const pending = (await c.get("/v1/approvals")).json().items;
    expect(pending).toHaveLength(1);
    const dec = await c.post(`/v1/approvals/${ap.json().approvalId}/decide`, { decision: "approve", comment: "#general" });
    expect(dec.statusCode).toBe(200);
    const resume = t.enqueuer.jobs.filter((j) => (j.data as { runId: string }).runId === runId && (j.data as { resume?: boolean }).resume);
    expect(resume).toHaveLength(1);
    expect(resume[0]!.jobId).toMatch(new RegExp(`^${runId}:resume:\\d+$`));
    const got = (await internal(t, "GET", `/internal/approvals/${ap.json().approvalId}`)).json();
    expect(got).toMatchObject({ status: "approved", comment: "#general" });
    expect((await c.post(`/v1/approvals/${ap.json().approvalId}/decide`, { decision: "reject" })).statusCode).toBe(409);

    await internal(t, "PATCH", `/internal/runs/${runId}`, { status: "succeeded", output: { result: "done" } });
    const back = await internal(t, "PATCH", `/internal/runs/${runId}`, { status: "running" });
    expect(back.json().run.status).toBe("succeeded");
    const simple = (await internal(t, "GET", `/internal/runs/${runId}`)).json();
    expect(simple).toMatchObject({ id: runId, status: "succeeded", output: { result: "done" } });
    const detail = (await c.get(`/v1/runs/${runId}`)).json();
    expect(detail.events.map((e: { seq: number }) => e.seq)).toEqual([1, 2, 3]);
  });

  it("cancels a run and its children; internal child runs link to existing tasks", async () => {
    const org = await createOrg();
    const tpl = await createTemplate();
    const { c } = await loggedIn(t.app, org.id, "owner");
    const hire = (await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    const parent = (await c.post(`/v1/hires/${hire.id}/tasks`, { title: "Parent" })).json();
    const task = (await internal(t, "POST", "/internal/tasks", { orgId: org.id, divisionId: null, hireId: hire.id, parentTaskId: parent.taskId, title: "child", description: "d" })).json();
    const child = await internal(t, "POST", "/internal/runs", { orgId: org.id, kind: "agent", refId: hire.id, input: { prompt: "p" }, parentRunId: parent.runId, taskId: task.taskId }, { "x-kz-idempotency-key": "child-1" });
    expect(child.statusCode).toBe(201);
    expect(child.json().taskId).toBe(task.taskId);
    const dup = await internal(t, "POST", "/internal/runs", { orgId: org.id, kind: "agent", refId: hire.id, input: { prompt: "p" }, parentRunId: parent.runId, taskId: task.taskId }, { "x-kz-idempotency-key": "child-1" });
    expect(dup.json().runId).toBe(child.json().runId);
    const cancel = await c.post(`/v1/runs/${parent.runId}/cancel`);
    expect(cancel.json().cancelled).toBe(2);
    const [r] = await ownerDb.select().from(runs).where(eq(runs.id, child.json().runId));
    expect(r!.status).toBe("cancelled");
    expect((await internal(t, "PATCH", `/internal/runs/${child.json().runId}`, { status: "running" })).json().run.status).toBe("cancelled");
  });

  it("streams run events over SSE and closes when finished", async () => {
    const org = await createOrg();
    const tpl = await createTemplate();
    const { c } = await loggedIn(t.app, org.id, "owner");
    const hire = (await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    const { runId } = (await c.post(`/v1/hires/${hire.id}/tasks`, { title: "x" })).json();
    await internal(t, "POST", `/internal/runs/${runId}/events`, { events: [{ type: "message", data: { text: "hello" } }] });
    await internal(t, "PATCH", `/internal/runs/${runId}`, { status: "succeeded" });
    const res = await c.get(`/v1/runs/${runId}/stream`);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.body).toContain("event: run_event");
    expect(res.body).toContain("hello");
    expect(res.body).toContain("event: end");
    const other = await createOrg();
    const { c: o } = await loggedIn(t.app, other.id, "owner");
    expect((await o.get(`/v1/runs/${runId}/stream`)).statusCode).toBe(404);
  });

  it("connectors proxy merges custom connectors and returns 503 when unreachable", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id, "admin");
    const gen = await c.post("/v1/connectors/generate", { name: "Acme ERP", openapiUrl: "https://example.com/openapi.json" });
    expect(gen.statusCode).toBe(201);
    const list = (await c.get("/v1/connectors")).json().items as Array<{ key: string; custom: boolean }>;
    expect(list.map((x) => x.key)).toEqual(expect.arrayContaining(["slack", "acme-erp"]));
    t.connectors.down = true;
    try {
      const down = await c.get("/v1/connectors");
      expect(down.statusCode).toBe(503);
      expect(down.json().error.code).toBe("connectors_unavailable");
    } finally { t.connectors.down = false; }
  });

  it("dashboard returns headline numbers", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id, "viewer");
    const d = await c.get("/v1/dashboard");
    expect(d.statusCode).toBe(200);
    expect(d.json()).toMatchObject({ activeHires: 0, pendingApprovals: 0, recentRuns: [] });
  });
});
