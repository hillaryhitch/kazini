/**
 * Access separation (benefits are owner/admin only, enforced server-side) and hire requests.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { isFinancialKey, type Role } from "@kazini/shared";
import { createOrg, createTemplate, internal, loggedIn, makeApp, ownerDb, type TestApp } from "./helpers.js";
import { auditLogs, hires } from "../src/db/schema.js";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

/** Every key path in a JSON value whose key is a benefit / financial field. */
function financialPaths(v: unknown, path = "$"): string[] {
  if (Array.isArray(v)) return v.flatMap((x, i) => financialPaths(x, `${path}[${i}]`));
  if (v && typeof v === "object") {
    return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => [
      ...(isFinancialKey(k) ? [`${path}.${k}`] : []),
      // Run input/output and graphs are user content, passed through untouched.
      ...(["input", "output", "graph", "config", "result", "content", "systemPrompt", "manifest", "inputSchema", "outputSchema"].includes(k) ? [] : financialPaths(x, `${path}.${k}`)),
    ]);
  }
  return [];
}
const BANNED = /saving|humanEquivalent|hoursSaved|margin|markup|invoice|spend|costUsd|chargeKes|Kes":/i;

async function orgWithWork() {
  const org = await createOrg({ markupPct: 20 });
  const tpl = await createTemplate(undefined, 600);
  const admin = await loggedIn(t.app, org.id, "admin");
  const hire = (await admin.c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 6000 })).json().hire;
  const member = await loggedIn(t.app, org.id, "member");
  const task = await member.c.post(`/v1/hires/${hire.id}/tasks`, { title: "Summarise churn" });
  expect(task.statusCode).toBe(201);
  // Meter some usage so every money field has a value to leak.
  const u = await internal(t, "POST", "/internal/usage", { orgId: org.id, runId: task.json().runId, hireId: hire.id, model: "m", inputTokens: 50_000, outputTokens: 4_000, activeSeconds: 1800 });
  expect(u.statusCode).toBe(200);
  return { org, tpl, admin, member, hire, runId: task.json().runId as string };
}

describe("benefits and financial data are owner/admin only", () => {
  it("permissions: benefits.view and billing.view are owner/admin; hiring is admin-only; members may request", async () => {
    const org = await createOrg();
    const perms = async (role: Role) => (await loggedIn(t.app, org.id, role)).c.get("/v1/auth/me").then((r) => r.json().permissions as string[]);
    for (const role of ["owner", "admin"] as Role[]) expect(await perms(role)).toEqual(expect.arrayContaining(["benefits.view", "billing.view", "hires.create", "divisions.create"]));
    for (const role of ["manager", "member", "viewer"] as Role[]) {
      const p = await perms(role);
      expect(p).not.toContain("benefits.view");
      expect(p).not.toContain("billing.view");
      expect(p).not.toContain("hires.create");
      expect(p).not.toContain("divisions.create");
      expect(p.includes("hires.request")).toBe(role !== "viewer");
    }
  });

  it("a member's responses contain no savings, cost-comparison or billing fields on any screen's endpoint", async () => {
    const w = await orgWithWork();
    const endpoints = ["/v1/dashboard", "/v1/auth/me", "/v1/orgs/current", "/v1/hires", `/v1/hires/${w.hire.id}`, "/v1/catalog/agents", `/v1/catalog/agents/${w.tpl.id}`,
      "/v1/catalog/divisions", "/v1/runs", `/v1/runs/${w.runId}`, "/v1/divisions", "/v1/tasks", "/v1/trail", "/v1/hire-requests"];
    for (const role of ["member", "manager", "viewer"] as Role[]) {
      const { c } = role === "member" ? w.member : await loggedIn(t.app, w.org.id, role);
      for (const url of endpoints) {
        const r = await c.get(url);
        expect(r.statusCode, `${role} ${url}`).toBe(200);
        expect(financialPaths(r.json()), `${role} ${url}`).toEqual([]);
        expect(r.body, `${role} ${url}`).not.toMatch(BANNED);
      }
      expect((await c.get("/v1/billing/summary")).statusCode, role).toBe(403);
      expect((await c.get("/v1/billing/invoices")).statusCode, role).toBe(403);
    }
  });

  it("non-admins get a usage dashboard (their own work, agent hours, budget hours) instead of benefits", async () => {
    const w = await orgWithWork();
    const d = (await w.member.c.get("/v1/dashboard")).json();
    expect(d.view).toBe("usage");
    expect(d.usage.myRuns30d).toBe(1);
    expect(d.usage.myAgentHours30d).toBe(0.5);
    expect(d.usage.myTasksByStatus).toEqual({ todo: 1 });
    expect(d.usage.hires).toEqual([expect.objectContaining({ id: w.hire.id, activeHours: 0.5, budgetHoursUsed: 0.5, budgetHours: expect.any(Number), budgetHoursRemaining: expect.any(Number) })]);
    // 6000 KES cap at 600/h + 20% markup = 720/h -> ~8.33 h; 0.5 h used.
    expect(d.usage.hires[0].budgetHours).toBeCloseTo(8.33, 1);
    const h = (await w.member.c.get(`/v1/hires/${w.hire.id}`)).json().hire;
    expect(h).toMatchObject({ budgetHoursUsed: 0.5, budgetUsedPct: 6 });
    expect(h.budgetCapKes).toBeUndefined();

    const a = (await w.admin.c.get("/v1/dashboard")).json();
    expect(a.view).toBe("benefits");
    expect(a.savings30dKes).toEqual(expect.any(Number));
    expect(a.humanEquivalentKes30d).toBeGreaterThan(0);
    expect(a.spend30dKes).toBe(360); // 0.5 h × 600 × 1.20
    expect((await w.admin.c.get(`/v1/hires/${w.hire.id}`)).json().hire.budgetCapKes).toBe(6000);
  });

  it("managers still manage hires but cannot change money (budgets)", async () => {
    const w = await orgWithWork();
    const { c: mgr } = await loggedIn(t.app, w.org.id, "manager");
    expect((await mgr.patch(`/v1/hires/${w.hire.id}`, { status: "paused" })).statusCode).toBe(200);
    expect((await mgr.patch(`/v1/hires/${w.hire.id}`, { budgetCapKes: 99_000 })).statusCode).toBe(403);
  });
});

describe("hire requests", () => {
  it("a member requests an agent, sees only their own requests; a viewer cannot request", async () => {
    const org = await createOrg();
    const tpl = await createTemplate(undefined, 500);
    const m1 = await loggedIn(t.app, org.id, "member");
    const m2 = await loggedIn(t.app, org.id, "member");
    const body = { templateId: tpl.id, reason: "Weekly churn analysis for the Mombasa region", hoursPerMonth: 20, neededBy: "2099-01-31" };
    const r = await m1.c.post("/v1/hire-requests", body);
    expect(r.statusCode).toBe(201);
    expect(r.json().request).toMatchObject({ kind: "agent", status: "pending", hoursPerMonth: 20, neededBy: "2099-01-31", template: { id: tpl.id }, requestedBy: { id: m1.user.id } });
    expect((await m2.c.post("/v1/hire-requests", { ...body, reason: "Mine" })).statusCode).toBe(400); // reason too short
    expect((await m2.c.get("/v1/hire-requests")).json().items).toHaveLength(0);
    expect((await m1.c.get("/v1/hire-requests")).json()).toMatchObject({ scope: "mine", items: [{ id: r.json().request.id }] });
    const { c: viewer } = await loggedIn(t.app, org.id, "viewer");
    expect((await viewer.post("/v1/hire-requests", body)).statusCode).toBe(403);
    expect((await m1.c.post("/v1/hire-requests", { reason: "Need both kinds of help please", hoursPerMonth: 5 })).statusCode).toBe(400);
    expect((await m1.c.post("/v1/hire-requests", { ...body, neededBy: "2001-01-01" })).statusCode).toBe(400);
  });

  it("creation is idempotent with x-kz-idempotency-key", async () => {
    const org = await createOrg();
    const tpl = await createTemplate();
    const m = await loggedIn(t.app, org.id, "member");
    const body = { templateId: tpl.id, reason: "Draft customer replies in Swahili", hoursPerMonth: 10 };
    const a = await m.c.req("POST", "/v1/hire-requests", body, { headers: { "x-kz-idempotency-key": "req-1" } });
    const b = await m.c.req("POST", "/v1/hire-requests", body, { headers: { "x-kz-idempotency-key": "req-1" } });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.headers["x-kz-idempotent-replay"]).toBe("true");
    expect(b.json().request.id).toBe(a.json().request.id);
    expect((await m.c.get("/v1/hire-requests")).json().items).toHaveLength(1);
  });

  it("an admin approves: the hire is created with the requested monthly hours as budget and appears in the team", async () => {
    const org = await createOrg({ markupPct: 10 });
    const tpl = await createTemplate(undefined, 500);
    const m = await loggedIn(t.app, org.id, "member");
    const admin = await loggedIn(t.app, org.id, "admin");
    const req1 = (await m.c.post("/v1/hire-requests", { templateId: tpl.id, reason: "Monthly KPI pack for the board", hoursPerMonth: 12 })).json().request;
    expect((await m.c.post(`/v1/hire-requests/${req1.id}/approve`, {})).statusCode).toBe(403);
    const all = (await admin.c.get("/v1/hire-requests?status=pending")).json();
    expect(all.scope).toBe("all");
    expect(all.items.map((x: { id: string }) => x.id)).toContain(req1.id);

    const ok = await admin.c.req("POST", `/v1/hire-requests/${req1.id}/approve`, { note: "Approved for Q1" }, { headers: { "x-kz-idempotency-key": "ap-1" } });
    expect(ok.statusCode).toBe(200);
    const { request, hire } = ok.json();
    expect(request).toMatchObject({ status: "approved", decidedBy: { id: admin.user.id }, decisionNote: "Approved for Q1", hireId: hire.id });
    expect(hire.budgetCapKes).toBe(6600); // 12 h × 500 × 1.10
    expect(hire.budgetHours).toBeCloseTo(13.2, 1); // before any work: at the list rate
    const again = await admin.c.post(`/v1/hire-requests/${req1.id}/approve`, {});
    expect(again.statusCode).toBe(200);
    expect(again.json().hire.id).toBe(hire.id); // no second hire
    expect(await ownerDb.select().from(hires).where(and(eq(hires.orgId, org.id), eq(hires.templateId, tpl.id)))).toHaveLength(1);
    // The member sees it approved, and can now work with the hire, without the money fields.
    const mine = (await m.c.get("/v1/hire-requests")).json().items[0];
    expect(mine).toMatchObject({ status: "approved", hireId: hire.id });
    const team = (await m.c.get("/v1/hires")).json().items;
    expect(team.find((h: { id: string }) => h.id === hire.id)).toMatchObject({ budgetHours: expect.any(Number) });
    expect(team[0].budgetCapKes).toBeUndefined();
    expect((await m.c.post(`/v1/hire-requests/${req1.id}/cancel`, {})).statusCode).toBe(409);
  });

  it("approving a division request staffs the division", async () => {
    const org = await createOrg();
    const tpl = await createTemplate(undefined, 400);
    const [dt] = await ownerDb.insert((await import("../src/db/schema.js")).divisionTemplates).values({
      orgId: org.id, slug: `dt-${Date.now()}`, name: "Insights Pod", summary: "s", defaultBudgetKes: 1000,
      structure: { roles: [{ key: "lead", title: "Lead", templateId: tpl.id, reportsTo: null, responsibilities: "" }, { key: "analyst", title: "Analyst", templateId: tpl.id, reportsTo: "lead", responsibilities: "" }] },
    }).returning();
    const m = await loggedIn(t.app, org.id, "member");
    const admin = await loggedIn(t.app, org.id, "owner");
    const r = (await m.c.post("/v1/hire-requests", { divisionTemplateId: dt!.id, reason: "Quarterly customer insights", hoursPerMonth: 10 })).json().request;
    expect(r).toMatchObject({ kind: "division", divisionTemplate: { name: "Insights Pod", roles: 2 } });
    const ok = (await admin.c.post(`/v1/hire-requests/${r.id}/approve`, {})).json();
    expect(ok.division).toMatchObject({ name: "Insights Pod", budgetCapKes: 4000, goal: "Quarterly customer insights" });
  });

  it("decline needs a note; only the requester can cancel; every action is audited", async () => {
    const org = await createOrg();
    const tpl = await createTemplate();
    const m = await loggedIn(t.app, org.id, "member");
    const other = await loggedIn(t.app, org.id, "member");
    const admin = await loggedIn(t.app, org.id, "admin");
    const mk = async () => (await m.c.post("/v1/hire-requests", { templateId: tpl.id, reason: "Contract review backlog", hoursPerMonth: 8 })).json().request;
    const a = await mk();
    expect((await admin.c.post(`/v1/hire-requests/${a.id}/decline`, {})).statusCode).toBe(400);
    const d = await admin.c.post(`/v1/hire-requests/${a.id}/decline`, { note: "Use the existing Legal hire" });
    expect(d.json().request).toMatchObject({ status: "declined", decisionNote: "Use the existing Legal hire" });
    expect((await admin.c.post(`/v1/hire-requests/${a.id}/approve`, {})).statusCode).toBe(409);
    const b = await mk();
    expect((await other.c.post(`/v1/hire-requests/${b.id}/cancel`, {})).statusCode).toBe(403);
    expect((await m.c.post(`/v1/hire-requests/${b.id}/cancel`, {})).json().request.status).toBe("cancelled");
    // Audit rows are written after the response is sent.
    let actions: string[] = [];
    for (let i = 0; i < 20 && !actions.includes("hire_requests.cancel"); i++) {
      await new Promise((r) => setTimeout(r, 50));
      actions = (await ownerDb.select().from(auditLogs).where(eq(auditLogs.orgId, org.id))).map((x) => x.action);
    }
    expect(actions).toEqual(expect.arrayContaining(["hire_requests.create", "hire_requests.decline", "hire_requests.cancel"]));
  });
});
