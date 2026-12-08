/** Custom divisions: lead and specialists hired or reused, hours-based budgets, per-agent minutes and rates. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createOrg, createTemplate, internal, loggedIn, makeApp, ownerDb, type TestApp } from "./helpers.js";
import { divisions, hires, orgs } from "../src/db/schema.js";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

describe("custom divisions", () => {
  it("an admin builds one from an existing hire and new hires; new hires get 20 hours at their own rate by default", async () => {
    const org = await createOrg();
    await ownerDb.update(orgs).set({ markupPct: 10 }).where(eq(orgs.id, org.id));
    const lead = await createTemplate(undefined, 600);
    const analyst = await createTemplate(undefined, 300);
    const writer = await createTemplate(undefined, 100);
    const admin = await loggedIn(t.app, org.id, "admin");
    const member = await loggedIn(t.app, org.id, "member");
    const existing = (await admin.c.post("/v1/hires", { templateId: lead.id, budgetCapKes: 5000, displayName: "Existing Lead" })).json().hire;

    const body = { name: "Revenue squad", goal: "Find leaks in revenue.", lead: { hireId: existing.id }, specialists: [{ templateId: analyst.id, displayName: "Ana" }, { templateId: writer.id, hours: 5, displayName: "Wri" }] };
    expect((await member.c.post("/v1/divisions/custom", body)).statusCode).toBe(403);
    const res = await admin.c.post("/v1/divisions/custom", body);
    expect(res.statusCode).toBe(201);
    const d = res.json().division;
    // 5000 (existing) + 20h x 300 x 1.1 (6600) + 5h x 100 x 1.1 (550)
    expect(d.budgetCapKes).toBe(12150);

    const rows = await ownerDb.select().from(hires).where(eq(hires.divisionId, d.id));
    const by = Object.fromEntries(rows.map((h) => [h.displayName, h]));
    expect(rows).toHaveLength(3);
    expect(Number(by["Ana"]!.budgetCapKes)).toBe(6600);
    expect(Number(by["Ana"]!.hourlyRateKes)).toBe(300);
    expect(Number(by["Wri"]!.budgetCapKes)).toBe(550);
    expect(by["Existing Lead"]!.id).toBe(existing.id);
    const [row] = await ownerDb.select().from(divisions).where(eq(divisions.id, d.id));
    expect(row!.leadHireId).toBe(existing.id);
    expect(row!.structure.roles.map((r) => [r.key, r.reportsTo, Boolean(r.hireId)])).toEqual([["lead", null, true], ["specialist-1", "lead", true], ["specialist-2", "lead", true]]);

    const detail = (await admin.c.get(`/v1/divisions/${d.id}`)).json();
    expect(detail.orgChart).toHaveLength(3);
  });

  it("refuses duplicates, hires already in a division, unavailable templates and empty budgets", async () => {
    const org = await createOrg();
    const tpl = await createTemplate(undefined, 200);
    const admin = await loggedIn(t.app, org.id, "admin");
    const h = (await admin.c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    const base = { name: "X", goal: "g", specialists: [{ templateId: tpl.id }] };
    expect((await admin.c.post("/v1/divisions/custom", { ...base, lead: { hireId: h.id }, specialists: [{ hireId: h.id }] })).statusCode).toBe(400);
    expect((await admin.c.post("/v1/divisions/custom", { ...base, lead: { hireId: h.id } })).statusCode).toBe(201);
    const second = await admin.c.post("/v1/divisions/custom", { ...base, lead: { hireId: h.id } });
    expect(second.statusCode).toBe(400);
    expect(second.json().error.message).toMatch(/already belongs to a division/);
    expect((await admin.c.post("/v1/divisions/custom", { ...base, lead: { templateId: crypto.randomUUID() } })).statusCode).toBe(400);
    expect((await admin.c.post("/v1/divisions/custom", { ...base, lead: { templateId: tpl.id }, specialists: [] })).statusCode).toBe(400);
  });

  it("a run's usage lists each agent's own minutes at its own rate plus the total, and hides money from non-admins", async () => {
    const org = await createOrg();
    const leadT = await createTemplate(undefined, 600);
    const specT = await createTemplate(undefined, 300);
    const admin = await loggedIn(t.app, org.id, "admin");
    const member = await loggedIn(t.app, org.id, "member");
    const d = (await admin.c.post("/v1/divisions/custom", { name: "Squad", goal: "g", lead: { templateId: leadT.id, displayName: "Boss" }, specialists: [{ templateId: specT.id, displayName: "Spec" }] })).json().division;
    const rows = await ownerDb.select().from(hires).where(eq(hires.divisionId, d.id));
    const boss = rows.find((h) => h.displayName === "Boss")!;
    const spec = rows.find((h) => h.displayName === "Spec")!;
    const run = (await admin.c.post(`/v1/divisions/${d.id}/run`, {})).json().runId as string;
    // The specialist's work happens in a child run of the division run.
    const task = (await admin.c.post(`/v1/hires/${spec.id}/tasks`, { title: "Sub task" })).json();
    await ownerDb.execute(`update runs set parent_run_id = '${run}' where id = '${task.runId}'` as never);
    const use = (runId: string, hireId: string, secs: number) => internal(t, "POST", "/internal/usage", { orgId: org.id, runId, hireId, model: "m", inputTokens: 0, outputTokens: 0, activeSeconds: secs });
    await use(run, boss.id, 600);
    await use(task.runId, spec.id, 1800);

    const a = (await admin.c.get(`/v1/runs/${run}`)).json().usage;
    expect(a.totalActiveMinutes).toBe(40);
    const byName = Object.fromEntries(a.byAgent.map((x: { displayName: string }) => [x.displayName, x]));
    expect(byName["Boss"]).toMatchObject({ activeMinutes: 10, hourlyRateKes: 600, chargeKes: 100 });
    expect(byName["Spec"]).toMatchObject({ activeMinutes: 30, hourlyRateKes: 300, chargeKes: 150 });
    expect(a.totalChargeKes).toBe(250);

    const m = (await member.c.get(`/v1/runs/${run}`)).json().usage;
    expect(m.totalActiveMinutes).toBe(40);
    expect(m.byAgent.map((x: { activeMinutes: number }) => x.activeMinutes).sort((x: number, y: number) => x - y)).toEqual([10, 30]);
    expect(JSON.stringify(m)).not.toMatch(/chargeKes|hourlyRateKes|totalChargeKes/);

    const summary = (await admin.c.get("/v1/billing/summary")).json();
    const div = summary.byDivision.find((x: { divisionId: string }) => x.divisionId === d.id);
    expect(div.members.map((x: { displayName: string; chargeKes: number }) => [x.displayName, x.chargeKes]).sort()).toEqual([["Boss", 100], ["Spec", 150]]);
  });
});
