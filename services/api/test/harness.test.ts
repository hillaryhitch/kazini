import { readFileSync } from "node:fs";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentTemplates, hires } from "../src/db/schema.js";
import { createOrg, createTemplate, internal, loggedIn, makeApp, ownerDb, type TestApp } from "./helpers.js";

const migration = readFileSync(new URL("../migrations/0012_harness.sql", import.meta.url), "utf8").split("\n").filter((l) => !l.startsWith("ALTER TABLE")).join("\n");
const slugs = ["deep-research-agent", "competitor-mapping-agent", "copywriter"];
let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => {
  const ids = (await ownerDb.select({ id: agentTemplates.id }).from(agentTemplates).where(inArray(agentTemplates.slug, slugs))).map((x) => x.id);
  if (ids.length) { await ownerDb.delete(hires).where(inArray(hires.templateId, ids)); await ownerDb.delete(agentTemplates).where(inArray(agentTemplates.id, ids)); }
  await t.app.close();
});

describe("execution harness", () => {
  it("migration 0012 puts the five engineering/data/research agents on OpenCode and leaves the rest native", async () => {
    const mk = async (slug: string) => (await ownerDb.insert(agentTemplates).values({ slug, name: slug, title: "T", summary: "s", skills: [], systemPrompt: "A system prompt that is long enough.", defaultTools: [], hourlyRateKes: 100, model: "m", category: "research" }).returning())[0]!;
    const [a, b, c] = [await mk("deep-research-agent"), await mk("competitor-mapping-agent"), await mk("copywriter")];
    expect([a, b, c].map((x) => x.harness)).toEqual(["native", "native", "native"]); // default
    await ownerDb.execute(sql.raw(migration));
    const rows = await ownerDb.select().from(agentTemplates).where(inArray(agentTemplates.id, [a.id, b.id, c.id]));
    expect(Object.fromEntries(rows.map((r) => [r.slug, r.harness]))).toEqual({ "deep-research-agent": "opencode", "competitor-mapping-agent": "opencode", copywriter: "native" });
    await expect(ownerDb.execute(sql`update agent_templates set harness = 'bash' where id = ${a.id}`)).rejects.toThrow();
  });

  it("harness is exposed on the catalogue, on a hire's template summary and on the run, and reaches the runtime's run context", async () => {
    const org = await createOrg();
    const tpl = await createTemplate();
    await ownerDb.update(agentTemplates).set({ harness: "opencode" }).where(eq(agentTemplates.id, tpl.id));
    const { c } = await loggedIn(t.app, org.id, "admin");
    const list = (await c.get("/v1/catalog/agents")).json().items as Array<{ id: string; harness: string }>;
    expect(list.find((x) => x.id === tpl.id)!.harness).toBe("opencode");
    const hire = (await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).json().hire;
    expect((await c.get("/v1/hires")).json().items.find((h: { id: string }) => h.id === hire.id).template.harness).toBe("opencode");
    const { runId } = (await c.post(`/v1/hires/${hire.id}/tasks`, { title: "t" })).json();
    expect((await c.get(`/v1/runs/${runId}`)).json().harness).toBe("opencode");
    const ctx = (await internal(t, "GET", `/internal/runs/${runId}/context?orgId=${org.id}`)).json();
    expect(ctx.hire.harness).toBe("opencode");
    // a native agent reports native
    const native = await createTemplate();
    const h2 = (await c.post("/v1/hires", { templateId: native.id, budgetCapKes: 1000 })).json().hire;
    const r2 = (await c.post(`/v1/hires/${h2.id}/tasks`, { title: "t" })).json().runId;
    expect((await c.get(`/v1/runs/${r2}`)).json().harness).toBe("native");
  });

  it("tenants cannot choose a harness for their own templates", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id, "admin");
    const res = await c.post("/v1/catalog/agents", { name: "Mine", title: "T", systemPrompt: "A private agent prompt that is long enough.", hourlyRateKes: 300, category: "data", harness: "opencode" });
    expect(res.statusCode === 201 ? res.json().template.harness : "rejected").not.toBe("opencode");
  });
});
