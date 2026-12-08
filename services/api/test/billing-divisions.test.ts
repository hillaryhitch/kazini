import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { chargeKes, tokenCostUsd } from "@kazini/shared";
import { createOrg, createTemplate, internal, loggedIn, makeApp, ownerDb, type TestApp } from "./helpers.js";
import { divisions, hires, runs, usageEvents } from "../src/db/schema.js";
import { splitBudget } from "../src/lib/divisions.js";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

const pricing = { inputUsdPerMTok: 2, outputUsdPerMTok: 10, usdKes: 129 };

describe("usage metering & budgets", () => {
  it("charges active time at the hire's rate plus org markup and updates all totals", async () => {
    const org = await createOrg({ markupPct: 25 });
    const tpl = await createTemplate(undefined, 600);
    const { c } = await loggedIn(t.app, org.id, "owner");
    const hire = (await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    expect(hire.hourlyRateKes).toBe(600);
    const task = (await c.post(`/v1/hires/${hire.id}/tasks`, { title: "Do it", description: "now" })).json();
    expect(t.enqueuer.jobs.find((j) => j.jobId === task.runId)?.queue).toBe("agent-task");

    const r = await internal(t, "POST", "/internal/usage", { orgId: org.id, runId: task.runId, hireId: hire.id, model: "m", inputTokens: 100_000, outputTokens: 10_000, activeSeconds: 1800 });
    expect(r.statusCode).toBe(200);
    const expectedCharge = chargeKes(1800, 600, 25); // 0.5h * 600 * 1.25 = 375
    expect(expectedCharge).toBe(375);
    expect(r.json().chargeKes).toBe(375);
    expect(r.json().costUsd).toBeCloseTo(tokenCostUsd(100_000, 10_000, pricing), 6);
    expect(r.json().budgetRemainingKes).toBe(625);
    const [h] = await ownerDb.select().from(hires).where(eq(hires.id, hire.id));
    expect(h!.spentKes).toBe(375);
    expect(h!.activeSeconds).toBe(1800);
    const [run] = await ownerDb.select().from(runs).where(eq(runs.id, task.runId));
    expect(run!.chargeKes).toBe(375);
    expect(run!.costUsd).toBeCloseTo(0.3, 6);
    expect(await ownerDb.select().from(usageEvents).where(eq(usageEvents.runId, task.runId))).toHaveLength(1);

    // Zero-token usage (trailing tool time) is valid; budget floors at 0 when exhausted.
    const r2 = await internal(t, "POST", "/internal/usage", { orgId: org.id, runId: task.runId, hireId: hire.id, model: "m", inputTokens: 0, outputTokens: 0, activeSeconds: 7200 });
    expect(r2.json().budgetRemainingKes).toBe(0);
    // New tasks are refused once the budget is exhausted.
    const blocked = await c.post(`/v1/hires/${hire.id}/tasks`, { title: "More" });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe("budget_exhausted");

    // Idempotent retries do not double charge.
    const body = { orgId: org.id, runId: task.runId, hireId: hire.id, model: "m", inputTokens: 1, outputTokens: 1, activeSeconds: 1 };
    const k = { "x-kz-idempotency-key": "usage-1" };
    const a1 = await internal(t, "POST", "/internal/usage", body, k);
    const a2 = await internal(t, "POST", "/internal/usage", body, k);
    expect(a2.json()).toEqual(a1.json());
    expect(a2.headers["x-kz-idempotent-replay"]).toBe("true");
    expect(await ownerDb.select().from(usageEvents).where(eq(usageEvents.runId, task.runId))).toHaveLength(3);

    const summary = await c.get("/v1/billing/summary");
    expect(summary.statusCode).toBe(200);
    const s = summary.json();
    expect(s.byHire[0].hireId).toBe(hire.id);
    expect(s.totals.chargeKes).toBeGreaterThan(375);
    expect(s.totals.humanEquivalentKes).toBeGreaterThan(0);
    expect(s.totals.hoursSaved).toBeGreaterThan(0);
  });

  it("division members' remaining budget is the min of hire and division", async () => {
    const org = await createOrg();
    const lead = await createTemplate(undefined, 1000), member = await createTemplate(undefined, 500);
    const { c } = await loggedIn(t.app, org.id, "owner");
    const res = await c.post("/v1/divisions", {
      name: "Squad", goal: "Ship", budgetCapKes: 1000,
      structure: { roles: [
        { key: "lead", title: "Lead", templateId: lead.id, reportsTo: null },
        { key: "m_a", title: "A", templateId: member.id, reportsTo: "lead" },
        { key: "m_b", title: "B", templateId: member.id, reportsTo: "lead" },
      ] },
    });
    expect(res.statusCode).toBe(201);
    const d = res.json().division;
    const roles = d.structure.roles as Array<{ key: string; hireId: string }>;
    expect(roles.every((r) => r.hireId)).toBe(true);
    expect(d.leadHireId).toBe(roles.find((r) => r.key === "lead")!.hireId);
    const hs = await ownerDb.select().from(hires).where(eq(hires.divisionId, d.id));
    expect(hs).toHaveLength(3);
    const byId = new Map(hs.map((h) => [h.id, h]));
    expect(byId.get(d.leadHireId)!.budgetCapKes).toBe(300);
    expect(byId.get(roles[1]!.hireId)!.budgetCapKes).toBe(350);
    expect(splitBudget(1000, 1)).toEqual({ lead: 1000, member: 0 });

    const run = (await c.post(`/v1/divisions/${d.id}/run`, { goal: "Go" })).json();
    expect(t.enqueuer.jobs.find((j) => j.jobId === run.runId)?.queue).toBe("division-run");
    // Spend on member A pushes the division close to its cap: B's remaining = division remaining.
    const memberA = roles[1]!.hireId, memberB = roles[2]!.hireId;
    await internal(t, "POST", "/internal/usage", { orgId: org.id, runId: run.runId, hireId: memberA, divisionId: d.id, model: "m", inputTokens: 0, outputTokens: 0, activeSeconds: 3600 * 1.3 }); // 650 KES
    const r = await internal(t, "POST", "/internal/usage", { orgId: org.id, runId: run.runId, hireId: memberB, model: "m", inputTokens: 0, outputTokens: 0, activeSeconds: 360 }); // 50 KES, division inferred
    expect(r.json().budgetRemainingKes).toBe(300); // hire B has 300 left, division 1000-700=300
    const [div] = await ownerDb.select().from(divisions).where(eq(divisions.id, d.id));
    expect(div!.spentKes).toBe(700);

    const detail = (await c.get(`/v1/divisions/${d.id}`)).json();
    expect(detail.orgChart).toHaveLength(3);
    expect(detail.orgChart[0].hire.displayName).toContain("Squad");
    expect(detail.spend.remainingKes).toBe(300);
    expect(detail.tasks.length).toBeGreaterThanOrEqual(1);

    const ctx = (await internal(t, "GET", `/internal/runs/${run.runId}/context`)).json();
    expect(ctx.division.hires).toHaveLength(3);
    expect(ctx.hire.id).toBe(d.leadHireId);
    expect(ctx.memory.namespaces).toContain(`division/${d.id}`);
    expect(ctx.memory.sessionId).toBe(run.runId);
  });

  it("rejects a division structure without exactly one lead", async () => {
    const org = await createOrg();
    const tpl = await createTemplate();
    const { c } = await loggedIn(t.app, org.id, "owner");
    const r = await c.post("/v1/divisions", { name: "x", goal: "y", budgetCapKes: 100, structure: { roles: [
      { key: "a1", title: "A", templateId: tpl.id, reportsTo: null }, { key: "b1", title: "B", templateId: tpl.id, reportsTo: null }] } });
    expect(r.statusCode).toBe(400);
  });
});
