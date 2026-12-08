import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentTemplates, hires } from "../src/db/schema.js";
import { createOrg, createTemplate, internal, loggedIn, makeApp, ownerDb, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

async function setup(harness: "native" | "opencode" | "handsfree" = "opencode") {
  const org = await createOrg();
  const tpl = await createTemplate();
  await ownerDb.update(agentTemplates).set({ harness }).where(eq(agentTemplates.id, tpl.id));
  const { c } = await loggedIn(t.app, org.id, "admin");
  return { org, tpl, c };
}

describe("per-agent harness selector (OpenCode default, Handsfree optional)", () => {
  it("default is the template's harness (OpenCode) with no override stored", async () => {
    const { org, tpl, c } = await setup();
    const hire = (await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    expect(hire).toMatchObject({ harness: "opencode", harnessOverride: null });
    expect((await ownerDb.select().from(hires).where(eq(hires.id, hire.id)))[0]!.harness).toBeNull();
    const { runId } = (await c.post(`/v1/hires/${hire.id}/tasks`, { title: "t" })).json();
    expect((await c.get(`/v1/runs/${runId}`)).json().harness).toBe("opencode");
    expect((await internal(t, "GET", `/internal/runs/${runId}/context?orgId=${org.id}`)).json().hire.harness).toBe("opencode");
  });

  it("choosing Handsfree in the hire flow persists and reaches the run header and the runtime", async () => {
    const { org, tpl, c } = await setup();
    const hire = (await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000, harness: "handsfree" })).json().hire;
    expect(hire).toMatchObject({ harness: "handsfree", harnessOverride: "handsfree" });
    expect((await c.get(`/v1/hires/${hire.id}`)).json().hire).toMatchObject({ harness: "handsfree" });
    expect((await c.get("/v1/hires")).json().items.find((h: { id: string }) => h.id === hire.id)).toMatchObject({ harness: "handsfree", template: { harness: "opencode" } });
    const { runId } = (await c.post(`/v1/hires/${hire.id}/tasks`, { title: "t" })).json();
    expect((await c.get(`/v1/runs/${runId}`)).json().harness).toBe("handsfree");
    expect((await internal(t, "GET", `/internal/runs/${runId}/context?orgId=${org.id}`)).json().hire.harness).toBe("handsfree");
  });

  it("switching an existing agent persists, can go back to OpenCode, and null returns to the template's", async () => {
    const { tpl, c } = await setup();
    const hire = (await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    expect((await c.patch(`/v1/hires/${hire.id}`, { harness: "handsfree" })).json().hire).toMatchObject({ harness: "handsfree", harnessOverride: "handsfree" });
    expect((await c.get(`/v1/hires/${hire.id}`)).json().hire.harness).toBe("handsfree");
    expect((await c.patch(`/v1/hires/${hire.id}`, { harness: "opencode" })).json().hire.harness).toBe("opencode");
    expect((await c.patch(`/v1/hires/${hire.id}`, { harness: null })).json().hire).toMatchObject({ harness: "opencode", harnessOverride: null });
    // a handsfree template defaults to handsfree and null follows it
    await ownerDb.update(agentTemplates).set({ harness: "handsfree" }).where(eq(agentTemplates.id, tpl.id));
    expect((await c.get(`/v1/hires/${hire.id}`)).json().hire.harness).toBe("handsfree");
  });

  it("rejects unknown harnesses, and refuses to switch a native agent (it has no workspace)", async () => {
    const { tpl, c } = await setup();
    const native = await setup("native");
    expect((await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000, harness: "bash" })).statusCode).toBe(400);
    expect((await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000, harness: "native" })).statusCode).toBe(400);
    expect((await native.c.post("/v1/hires", { templateId: native.tpl.id, budgetCapKes: 1000, harness: "handsfree" })).statusCode).toBe(400);
    const h = (await native.c.post("/v1/hires", { templateId: native.tpl.id, budgetCapKes: 1000 })).json().hire;
    expect(h.harness).toBe("native");
    expect((await native.c.patch(`/v1/hires/${h.id}`, { harness: "opencode" })).statusCode).toBe(400);
    const own = (await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    expect((await c.patch(`/v1/hires/${own.id}`, { harness: "native" })).statusCode).toBe(400);
  });

  it("a member without hires.manage cannot switch an agent; the database also refuses a bad value", async () => {
    const { org, tpl, c } = await setup();
    const hire = (await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    const viewer = (await loggedIn(t.app, org.id, "viewer")).c;
    expect((await viewer.patch(`/v1/hires/${hire.id}`, { harness: "handsfree" })).statusCode).toBe(403);
    await expect(ownerDb.execute(sql`update hires set harness = 'bash' where id = ${hire.id}`)).rejects.toThrow();
    await expect(ownerDb.execute(sql`update agent_templates set harness = 'bash' where id = ${tpl.id}`)).rejects.toThrow();
    await ownerDb.execute(sql`update agent_templates set harness = 'handsfree' where id = ${tpl.id}`); // allowed since 0017
  });
});

describe("harness list and strong models (a recommendation, never an auto-switch)", () => {
  it("lists OpenCode as the default and Handsfree, with the env default list of strong models", async () => {
    const { c } = await setup();
    const r = (await c.get("/v1/harnesses")).json();
    expect(r.items).toEqual([{ id: "opencode", label: "OpenCode", default: true, enabled: true }, { id: "handsfree", label: "Handsfree", default: false, enabled: true }]);
    expect(r.strongModels).toEqual(expect.arrayContaining(["claude-opus-5-5", "claude-sonnet-5-5"]));
    expect(r.strongModelsConfigured).toBe(false);
  });

  it("an admin sets the list, it persists per org, other orgs are unaffected, and nothing switches by itself", async () => {
    const a = await setup();
    const other = await setup();
    const hire = (await a.c.post("/v1/hires", { templateId: a.tpl.id, budgetCapKes: 1000 })).json().hire;
    const res = await a.c.patch("/v1/orgs/current", { settings: { harness: { strongModels: ["my-strong-model", "claude-sonnet-5-5"] } } });
    expect(res.statusCode).toBe(200);
    expect((await a.c.get("/v1/harnesses")).json()).toMatchObject({ strongModels: ["my-strong-model", "claude-sonnet-5-5"], strongModelsConfigured: true });
    expect((await other.c.get("/v1/harnesses")).json().strongModelsConfigured).toBe(false);
    expect((await a.c.get(`/v1/hires/${hire.id}`)).json().hire.harness).toBe("opencode"); // still OpenCode
    expect((await a.c.patch("/v1/orgs/current", { settings: { harness: { strongModels: "nope" } } })).statusCode).toBe(400);
    expect((await a.c.patch("/v1/orgs/current", { settings: { harness: { strongModels: ["x"], extra: 1 } } })).statusCode).toBe(400);
    const viewer = (await loggedIn(t.app, a.org.id, "viewer")).c;
    expect((await viewer.patch("/v1/orgs/current", { settings: { harness: { strongModels: [] } } })).statusCode).toBe(403);
  });
});
