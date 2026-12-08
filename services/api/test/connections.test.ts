/** Connections: private vs org-shared, visibility, removal, required-connection status and credential release. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOrg, createTemplate, internal, loggedIn, makeApp, ownerDb, type TestApp } from "./helpers.js";
import { agentTemplates, auditLogs } from "../src/db/schema.js";
import { eq } from "drizzle-orm";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

const conn = (name: string, extra: Record<string, unknown> = {}) => ({ name, connector: "gmail", type: "oauth2", data: { accessToken: "ya29.secret-token" }, ...extra });

describe("connections", () => {
  it("members connect their own, see only theirs plus org-shared, and cannot touch others", async () => {
    const org = await createOrg();
    const admin = await loggedIn(t.app, org.id, "admin");
    const m1 = await loggedIn(t.app, org.id, "member");
    const m2 = await loggedIn(t.app, org.id, "member");
    const shared = (await admin.c.post("/v1/connections", conn("Shared inbox", { shared: true }))).json().connection;
    const own = (await m1.c.post("/v1/connections", conn("My mail"))).json().connection;
    expect(own.scope).toBe("user");
    expect((await m1.c.post("/v1/connections", conn("Sneaky", { shared: true }))).statusCode).toBe(403);

    const seen = async (c: typeof m1.c) => (await c.get("/v1/connections")).json().items.map((i: { name: string }) => i.name).sort();
    expect(await seen(m1.c)).toEqual(["My mail", "Shared inbox"]);
    expect(await seen(m2.c)).toEqual(["Shared inbox"]);
    expect(await seen(admin.c)).toEqual(["My mail", "Shared inbox"]);
    expect(JSON.stringify((await m2.c.get("/v1/credentials")).json())).not.toContain("My mail");

    expect((await m2.c.del(`/v1/connections/${own.id}`)).statusCode).toBe(404);
    expect((await m2.c.del(`/v1/connections/${shared.id}`)).statusCode).toBe(403);
    expect((await m1.c.del(`/v1/connections/${own.id}`)).statusCode).toBe(200);
    expect((await admin.c.del(`/v1/connections/${shared.id}`)).statusCode).toBe(200);
    const acts = (await ownerDb.select().from(auditLogs).where(eq(auditLogs.orgId, org.id))).map((a) => a.action);
    expect(acts).toEqual(expect.arrayContaining(["connections.connect", "connections.disconnect"]));
    expect(JSON.stringify(await ownerDb.select().from(auditLogs).where(eq(auditLogs.orgId, org.id)))).not.toContain("ya29.secret-token");
  });

  it("a hire's setup checklist is per user: own or org-shared satisfies it, someone else's private one does not", async () => {
    const org = await createOrg();
    const tpl = await createTemplate(undefined, 400, { category: "operations" });
    await ownerDb.update(agentTemplates).set({ requiredConnections: ["gmail|outlook-mail|imap"] }).where(eq(agentTemplates.id, tpl.id));
    const admin = await loggedIn(t.app, org.id, "admin");
    const m1 = await loggedIn(t.app, org.id, "member");
    const m2 = await loggedIn(t.app, org.id, "member");
    const hire = (await admin.c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    const setup = async (c: typeof m1.c) => (await c.get(`/v1/hires/${hire.id}/setup`)).json();
    expect((await setup(m1.c)).needsSetup).toBe(true);
    await m1.c.post("/v1/connections", conn("My mail"));
    expect((await setup(m1.c))).toMatchObject({ needsSetup: false, items: [{ satisfied: true, via: "own" }] });
    expect((await setup(m2.c)).needsSetup).toBe(true);
    await admin.c.post("/v1/connections", conn("Team mail", { shared: true }));
    expect((await setup(m2.c))).toMatchObject({ needsSetup: false, items: [{ via: "org" }] });
  });

  it("the runtime's run context reports what is missing for the requesting user; a private credential is released only to its owner's runs", async () => {
    const org = await createOrg();
    const tpl = await createTemplate(undefined, 400);
    await ownerDb.update(agentTemplates).set({ requiredConnections: ["gmail"] }).where(eq(agentTemplates.id, tpl.id));
    const admin = await loggedIn(t.app, org.id, "admin");
    const m1 = await loggedIn(t.app, org.id, "member");
    const m2 = await loggedIn(t.app, org.id, "member");
    const hire = (await admin.c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    const run1 = (await m1.c.post(`/v1/hires/${hire.id}/tasks`, { title: "a" })).json().runId as string;
    const run2 = (await m2.c.post(`/v1/hires/${hire.id}/tasks`, { title: "b" })).json().runId as string;
    const ctx = async (runId: string) => (await internal(t, "GET", `/internal/runs/${runId}/context?orgId=${org.id}`)).json().connections;
    expect(await ctx(run1)).toEqual({ required: ["gmail"], missing: ["gmail"] });
    const own = (await m1.c.post("/v1/connections", conn("My mail"))).json().connection;
    expect((await ctx(run1)).missing).toEqual([]);
    expect((await ctx(run2)).missing).toEqual(["gmail"]);
    const release = (runId: string) => internal(t, "GET", `/internal/credentials/${own.id}?orgId=${org.id}&runId=${runId}&connector=gmail`);
    expect((await release(run1)).statusCode).toBe(200);
    const denied = await release(run2);
    expect(denied.statusCode).toBe(403);
    expect(denied.body).not.toContain("ya29");
  });
});

describe("connection resolution for runs", () => {
  it("prefers the requester's own connection, falls back to the org-shared one, and is null when neither exists", async () => {
    const org = await createOrg();
    const tpl = await createTemplate();
    const admin = await loggedIn(t.app, org.id, "admin");
    const m1 = await loggedIn(t.app, org.id, "member");
    const m2 = await loggedIn(t.app, org.id, "member");
    const hire = (await admin.c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    const r1 = (await m1.c.post(`/v1/hires/${hire.id}/tasks`, { title: "a" })).json().runId as string;
    const r2 = (await m2.c.post(`/v1/hires/${hire.id}/tasks`, { title: "b" })).json().runId as string;
    const pick = async (runId: string) => (await internal(t, "GET", `/internal/runs/${runId}/connection?orgId=${org.id}&connector=gmail`)).json().credentialId;
    expect(await pick(r1)).toBeNull();
    const shared = (await admin.c.post("/v1/connections", conn("Shared", { shared: true }))).json().connection.id;
    const own = (await m1.c.post("/v1/connections", conn("Mine"))).json().connection.id;
    expect(await pick(r1)).toBe(own);
    expect(await pick(r2)).toBe(shared);
  });
});
