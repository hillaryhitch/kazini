import { readFileSync } from "node:fs";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { agentTemplates, hires } from "../src/db/schema.js";
import { createOrg, ownerDb } from "./helpers.js";

const migration = readFileSync(new URL("../migrations/0010_agent_names.sql", import.meta.url), "utf8");
const slugs = ["simulation-agent", "customer-care-specialist"];
afterAll(async () => {
  const ids = (await ownerDb.select({ id: agentTemplates.id }).from(agentTemplates).where(inArray(agentTemplates.slug, slugs))).map((x) => x.id);
  if (ids.length) { await ownerDb.delete(hires).where(inArray(hires.templateId, ids)); await ownerDb.delete(agentTemplates).where(inArray(agentTemplates.id, ids)); }
});

describe("migration 0010 renames the seeded agents", () => {
  it("renames old templates and their default-named hires, keeps ids and slugs, leaves chosen names alone", async () => {
    const org = await createOrg();
    const mk = async (slug: string, name: string, prompt: string) => (await ownerDb.insert(agentTemplates).values({
      slug, name, title: "T", summary: "s", skills: [], systemPrompt: prompt, defaultTools: [], hourlyRateKes: 100, model: "m", category: "data",
    }).returning())[0]!;
    const oracle = await mk("simulation-agent", "Oracle", "You are Oracle, a Simulation Agent hired through Kazini.");
    const relay = await mk("customer-care-specialist", "Relay", "You are Relay, a Customer Care Specialist hired through Kazini.");
    const h = async (templateId: string, displayName: string) => (await ownerDb.insert(hires).values({ orgId: org.id, templateId, hiredBy: null, displayName, hourlyRateKes: 100, budgetCapKes: 1000 }).returning())[0]!;
    const plain = await h(oracle.id, "Oracle");
    const seeded = await h(relay.id, "Relay — Customer Care");
    const suffixed = await h(oracle.id, "Oracle — Pricing What-ifs");
    const chosen = await h(oracle.id, "Pricing bot");

    await ownerDb.execute(sql.raw(migration));
    await ownerDb.execute(sql.raw(migration)); // idempotent

    const [o] = await ownerDb.select().from(agentTemplates).where(eq(agentTemplates.id, oracle.id));
    const [r] = await ownerDb.select().from(agentTemplates).where(eq(agentTemplates.id, relay.id));
    expect(o).toMatchObject({ slug: "simulation-agent", name: "Simulator", systemPrompt: "You are Simulator, a Simulation Agent hired through Kazini." });
    expect(r).toMatchObject({ slug: "customer-care-specialist", name: "Customer Care", systemPrompt: "You are a Customer Care Specialist hired through Kazini." });
    const names = Object.fromEntries((await ownerDb.select({ id: hires.id, n: hires.displayName }).from(hires).where(inArray(hires.id, [plain.id, seeded.id, suffixed.id, chosen.id]))).map((x) => [x.id, x.n]));
    expect(names).toEqual({ [plain.id]: "Simulator", [seeded.id]: "Customer Care", [suffixed.id]: "Simulator — Pricing What-ifs", [chosen.id]: "Pricing bot" });
  });
});
