import { readFileSync } from "node:fs";
import { and, inArray, isNull, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { agentTemplates } from "../src/db/schema.js";
import { TEMPLATES } from "../src/db/seed-data.js";
import { ownerDb } from "./helpers.js";

const NEW = ["recruiter", "network-monitor", "desktop-assistant"];
const migration = ["0013_recruiter_network_monitor", "0015_desktop_assistant"].map((n) => readFileSync(new URL(`../migrations/${n}.sql`, import.meta.url), "utf8")).join("\n");

describe("catalogue migration matches the seed", () => {
  afterAll(async () => { await ownerDb.delete(agentTemplates).where(and(isNull(agentTemplates.orgId), inArray(agentTemplates.slug, NEW))); });
  it("migrations 0013 and 0015 add Recruiter, Network Monitor and Desktop Assistant with the seed's content, and is safe to run again", async () => {
    // Other suites clean global templates, so apply the migration to a database that lacks them (an existing install).
    await ownerDb.delete(agentTemplates).where(and(isNull(agentTemplates.orgId), inArray(agentTemplates.slug, NEW)));
    await ownerDb.execute(sql.raw(migration));
    const rows = await ownerDb.select().from(agentTemplates).where(and(isNull(agentTemplates.orgId), inArray(agentTemplates.slug, NEW)));
    expect(rows.map((r) => r.slug).sort()).toEqual([...NEW].sort());
    expect(rows.find((r) => r.slug === "desktop-assistant")!.features).toEqual(["desktop"]);
    for (const row of rows) {
      const seed = TEMPLATES.find((x) => x.slug === row.slug)!;
      expect(row).toMatchObject({ name: seed.name, title: seed.title, category: seed.category, summary: seed.summary, skills: seed.skills, systemPrompt: seed.prompt, defaultTools: seed.tools, harness: seed.harness ?? "native", published: true });
      expect(Number(row.evalScore)).toBe(seed.evalScore);
      expect(Number(row.hourlyRateKes)).toBeGreaterThan(0);
      expect(row.evalReport).toMatchObject({ suite: seed.eval.suite, cases: seed.eval.cases });
    }
    await ownerDb.execute(sql.raw(migration));
    expect((await ownerDb.select().from(agentTemplates).where(and(isNull(agentTemplates.orgId), inArray(agentTemplates.slug, NEW)))).length).toBe(3);
  });

  it("the catalogue holds Finance, Legal and Copywriter alongside the two new agents, and every template has a unique slug", () => {
    const names = TEMPLATES.map((t) => t.name);
    for (const n of ["Finance", "Legal", "Copywriter", "Recruiter", "Network Monitor", "Desktop Assistant", "Customer Care", "Fraud Analyst", "Data Analyst"]) expect(names).toContain(n);
    expect(new Set(TEMPLATES.map((t) => t.slug)).size).toBe(TEMPLATES.length);
    expect(TEMPLATES.length).toBe(21);
  });
});
