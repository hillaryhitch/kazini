/** Run artifacts, per-user mailbox credentials and the access rules for the newer agents. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOrg, createTemplate, internal, loggedIn, makeApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

describe("run artifacts", () => {
  it("are saved by the runtime, versioned per name, and readable by members without financial fields", async () => {
    const org = await createOrg({ markupPct: 20 });
    const tpl = await createTemplate(undefined, 600, { category: "research" });
    const admin = await loggedIn(t.app, org.id, "admin");
    const hire = (await admin.c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 6000 })).json().hire;
    const member = await loggedIn(t.app, org.id, "member");
    const task = await member.c.post(`/v1/hires/${hire.id}/tasks`, { title: "Map the market" });
    const runId = task.json().runId as string;

    const first = await internal(t, "POST", `/internal/runs/${runId}/artifacts`, { kind: "market-map", name: "Market map", content: JSON.stringify({ market: "x" }) });
    expect(first.statusCode).toBe(201);
    expect(first.json().artifact.version).toBe(1);
    const second = await internal(t, "POST", `/internal/runs/${runId}/artifacts`, { kind: "market-map", name: "Market map", content: JSON.stringify({ market: "y" }) });
    expect(second.json().artifact.version).toBe(2);
    expect((await internal(t, "POST", `/internal/runs/${runId}/artifacts`, { kind: "nonsense", name: "x", content: "x" })).statusCode).toBe(400);

    const forRun = await member.c.get(`/v1/runs/${runId}/artifacts`);
    expect(forRun.statusCode).toBe(200);
    expect(forRun.json().items).toHaveLength(2);
    const forHire = await member.c.get(`/v1/hires/${hire.id}/artifacts?kind=market-map`);
    expect(forHire.json().items[0].version).toBe(2);
    expect(JSON.stringify(forRun.json())).not.toMatch(/Kes|charge|hourlyRate|markup/i);
  });

  it("do not leak across organisations", async () => {
    const a = await createOrg(); const b = await createOrg();
    const tpl = await createTemplate();
    const adminA = await loggedIn(t.app, a.id, "admin");
    const hireA = (await adminA.c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    const task = await adminA.c.post(`/v1/hires/${hireA.id}/tasks`, { title: "t" });
    const runId = task.json().runId as string;
    const saved = await internal(t, "POST", `/internal/runs/${runId}/artifacts`, { kind: "report", name: "r", content: "# secret" });
    const adminB = await loggedIn(t.app, b.id, "admin");
    expect((await adminB.c.get(`/v1/artifacts/${saved.json().artifact.id}`)).statusCode).toBe(404);
    expect((await adminB.c.get(`/v1/runs/${runId}/artifacts`)).json().items ?? []).toHaveLength(0);
  });
});

describe("mailbox agents use only the hirer's own mailbox", () => {
  it("rejects a mail credential created by someone else and accepts one the hirer created", async () => {
    const org = await createOrg();
    const tpl = await createTemplate(undefined, 400, { features: ["mailbox"], category: "operations" });
    const owner = await loggedIn(t.app, org.id, "owner");
    const admin = await loggedIn(t.app, org.id, "admin");
    const cred = (c: typeof owner.c, name: string) => c.post("/v1/credentials", { name, connector: "gmail", type: "oauth2", data: { accessToken: "ya29.x", refreshToken: "r" } });
    const theirs = (await cred(owner.c, "Owner mailbox")).json().credential.id as string;
    const mine = (await cred(admin.c, "Admin mailbox")).json().credential.id as string;
    const grants = (id: string) => [{ connector: "gmail", action: "list_messages", credentialId: id }];

    const bad = await admin.c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000, toolGrants: grants(theirs) });
    expect(bad.statusCode).toBe(403);
    const ok = await admin.c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000, toolGrants: grants(mine) });
    expect(ok.statusCode).toBe(201);
    const swap = await admin.c.patch(`/v1/hires/${ok.json().hire.id}`, { toolGrants: grants(theirs) });
    expect(swap.statusCode).toBe(403);
  });
});
