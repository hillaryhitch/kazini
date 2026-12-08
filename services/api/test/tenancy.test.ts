import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createOrg, createTemplate, internal, loggedIn, makeApp, type TestApp } from "./helpers.js";
import { hires } from "../src/db/schema.js";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

describe("tenant isolation (RLS + app filters)", () => {
  it("org B cannot read org A hires, workflows or credentials even with forged ids", async () => {
    const A = await createOrg({ name: "A" }), B = await createOrg({ name: "B" });
    const tpl = await createTemplate();
    const { c: a } = await loggedIn(t.app, A.id, "owner");
    const { c: b } = await loggedIn(t.app, B.id, "owner");
    const hire = (await a.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 5000 })).json().hire;
    const wf = (await a.post("/v1/workflows", { name: "secret wf" })).json().workflow;
    const cred = (await a.post("/v1/credentials", { name: "k", connector: "slack", type: "bearer", data: { token: "xoxb-1234567890-abcdefghijkl" } })).json().credential;

    expect((await b.get(`/v1/hires/${hire.id}`)).statusCode).toBe(404);
    expect((await b.patch(`/v1/hires/${hire.id}`, { status: "paused" })).statusCode).toBe(404);
    expect((await b.post(`/v1/hires/${hire.id}/tasks`, { title: "steal" })).statusCode).toBe(404);
    expect((await b.get(`/v1/workflows/${wf.id}`)).statusCode).toBe(404);
    expect((await b.del(`/v1/credentials/${cred.id}`)).statusCode).toBe(404);
    expect((await b.get("/v1/hires")).json().items).toHaveLength(0);
    expect((await b.get("/v1/credentials")).json().items).toHaveLength(0);
    // Hiring with a credential from another org is refused.
    expect((await b.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 10, toolGrants: [{ connector: "slack", action: "post_message", credentialId: cred.id }] })).statusCode).toBe(400);
    // Internal credential fetch with the wrong org fails.
    expect((await internal(t, "GET", `/internal/credentials/${cred.id}?orgId=${B.id}`)).statusCode).toBe(404);
  });

  it("RLS hides rows from the app role even without an org_id filter in SQL", async () => {
    const A = await createOrg(), B = await createOrg();
    const tpl = await createTemplate();
    const { c: a } = await loggedIn(t.app, A.id, "owner");
    const hire = (await a.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 5000 })).json().hire;
    const db = t.app.kz.database;
    const asB = await db.withOrg(B.id, (tx) => tx.execute(sql`select id from hires where id = ${hire.id}`));
    expect(asB).toHaveLength(0);
    const asA = await db.withOrg(A.id, (tx) => tx.execute(sql`select id from hires where id = ${hire.id}`));
    expect(asA).toHaveLength(1);
    // No org context at all: nothing visible.
    expect(await db.db.execute(sql`select id from hires`)).toHaveLength(0);
    // Writing a row for another org is blocked by WITH CHECK.
    await expect(db.withOrg(B.id, (tx) => tx.insert(hires).values({ orgId: A.id, templateId: tpl.id, displayName: "x", hourlyRateKes: 1, budgetCapKes: 1 }))).rejects.toThrow();
    // The app role is not a superuser and cannot bypass RLS.
    const [r] = await db.db.execute<{ su: string; bypass: boolean }>(sql`select current_setting('is_superuser') su, rolbypassrls bypass from pg_roles where rolname = current_user`);
    expect(r!.su).toBe("off");
    expect(r!.bypass).toBe(false);
  });

  it("global catalog is visible to every tenant; tenant-private templates are not", async () => {
    const A = await createOrg(), B = await createOrg();
    const { c: a } = await loggedIn(t.app, A.id, "owner");
    const { c: b } = await loggedIn(t.app, B.id, "owner");
    await createTemplate();
    const priv = await a.post("/v1/catalog/agents", { name: "Private Bot", title: "Internal", systemPrompt: "A private agent prompt that is long enough.", hourlyRateKes: 300, category: "data" });
    expect(priv.statusCode).toBe(201);
    const listB = (await b.get("/v1/catalog/agents")).json().items as Array<{ id: string; scope: string }>;
    expect(listB.some((x) => x.scope === "global")).toBe(true);
    expect(listB.some((x) => x.id === priv.json().template.id)).toBe(false);
    expect((await b.get(`/v1/catalog/agents/${priv.json().template.id}`)).statusCode).toBe(404);
  });

  it("audit_logs are append-only for the app role", async () => {
    const A = await createOrg();
    const db = t.app.kz.database;
    const cause = async (p: Promise<unknown>) => { try { await p; return "no error"; } catch (e) { return String((e as { cause?: Error }).cause?.message ?? e); } };
    expect(await cause(db.withOrg(A.id, (tx) => tx.execute(sql`update audit_logs set action = 'x'`)))).toMatch(/permission denied/);
    expect(await cause(db.withOrg(A.id, (tx) => tx.execute(sql`delete from audit_logs`)))).toMatch(/permission denied/);
  });
});
