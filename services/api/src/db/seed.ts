/**
 * Idempotent dev/demo seed (db:seed). Uses the OWNER connection (DATABASE_URL) and deterministic ids,
 * so re-running only refreshes catalog content and recomputes totals.
 */
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq, sql } from "drizzle-orm";
import { chargeKes, round2, suggestHourlyRateKes, tokenCostUsd, type PricingConfig } from "@kazini/shared";
import { loadConfig } from "../config.js";
import * as s from "./schema.js";
import { DIVISIONS, TEMPLATES } from "./seed-data.js";
import { hashPassword } from "../lib/auth.js";
import { generateKey } from "../lib/gateway.js";
import { credentialAad, maskSecret, Vault } from "../lib/vault.js";
import { createDatabase } from "./client.js";
import { createKeyProvider } from "../lib/key-provider.js";
import { createEmbedder } from "../lib/embeddings.js";
import { screenMemory } from "../lib/memory-guard.js";
import { splitBudget } from "../lib/divisions.js";
import { seedTrail } from "./seed-trail.js";

/** Deterministic UUID (v5-style layout) from a seed key. */
export function sid(key: string): string {
  const h = createHash("sha256").update(`kazini-seed:${key}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 17), 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
function prng(seed: number) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const daysAgo = (d: number, h = 10) => { const x = new Date(Date.now() - d * 86400_000); x.setUTCHours(h, 0, 0, 0); return x; };

export async function seed(databaseUrl: string, log: (m: string) => void = console.log) {
  const config = loadConfig();
  const client = postgres(databaseUrl, { max: 2, onnotice: () => {} });
  const db = drizzle(client, { schema: s });
  const keyDb = createDatabase(databaseUrl, { max: 2 });
  const pricing: PricingConfig = { inputUsdPerMTok: config.PRICE_INPUT_USD_PER_MTOK, outputUsdPerMTok: config.PRICE_OUTPUT_USD_PER_MTOK, usdKes: config.USD_KES_RATE };
  const vault = new Vault(await createKeyProvider(config, keyDb));
  const embedder = createEmbedder(config);
  const rnd = prng(2026);
  try {
    // ---- Catalog ----
    const tplId = (slug: string) => sid(`template:${slug}`);
    for (const t of TEMPLATES) {
      const rate = suggestHourlyRateKes(pricing, t.rate.inPerHour, t.rate.outPerHour, t.rate.margin);
      const values = {
        id: tplId(t.slug), orgId: null, slug: t.slug, name: t.name, title: t.title, avatar: `/avatars/${t.slug}.svg`, summary: t.summary,
        skills: t.skills, systemPrompt: t.prompt, defaultTools: t.tools, hourlyRateKes: rate, model: config.LITELLM_MODEL, category: t.category,
        evalScore: t.evalScore, features: t.features ?? [], requiredConnections: t.requiredConnections ?? [], harness: t.harness ?? "native",
        evalReport: { suite: t.eval.suite, cases: t.eval.cases, passRate: round2(t.evalScore / 100), strengths: t.eval.strengths, watchouts: t.eval.watchouts, evaluatedAt: "2026-11-01", method: "Held-out task suite scored by rubric + human spot checks (10%)" },
        version: 1, published: true,
      };
      await db.insert(s.agentTemplates).values(values).onConflictDoUpdate({ target: s.agentTemplates.id, set: { ...values, id: undefined } });
    }
    for (const d of DIVISIONS) {
      const structure = { roles: d.roles.map((r) => ({ key: r.key, title: r.title, templateId: tplId(r.template), reportsTo: r.reportsTo, responsibilities: r.responsibilities })) };
      const values = { id: sid(`division-template:${d.slug}`), orgId: null, slug: d.slug, name: d.name, summary: d.summary, structure, defaultBudgetKes: d.defaultBudgetKes, showcase: d.showcase };
      await db.insert(s.divisionTemplates).values(values).onConflictDoUpdate({ target: s.divisionTemplates.id, set: { ...values, id: undefined } });
    }
    log(`catalog: ${TEMPLATES.length} agent templates, ${DIVISIONS.length} division templates`);

    // ---- Orgs & users ----
    const demo = sid("org:demo"), acme = sid("org:acme");
    await db.insert(s.orgs).values([
      { id: demo, name: "Kazini Demo Co", slug: "kazini-demo", kind: "internal", markupPct: 0, settings: { memory: { enabled: true, shortTermTtlDays: 30, longTermTtlDays: null, allowPersonalData: false } } },
      { id: acme, name: "Acme Retail Ltd", slug: "acme-retail", kind: "external", markupPct: 25, settings: { memory: { enabled: true, shortTermTtlDays: 14, longTermTtlDays: 365, allowPersonalData: false } } },
    ]).onConflictDoNothing();
    const pw = config.SEED_OWNER_PASSWORD;
    if (!pw) throw new Error("SEED_OWNER_PASSWORD is required to seed demo users");
    const hash = await hashPassword(pw);
    const owner = sid("user:owner"), member = sid("user:member");
    for (const u of [
      { id: owner, email: "owner@kazini.local", name: "Demo Owner", platformAdmin: true },
      { id: member, email: "member@kazini.local", name: "Demo Member", platformAdmin: false },
    ]) {
      await db.insert(s.users).values({ ...u, passwordHash: hash }).onConflictDoUpdate({ target: s.users.id, set: { passwordHash: hash, disabled: false } });
    }
    await db.insert(s.memberships).values([
      { id: sid("m:owner:demo"), orgId: demo, userId: owner, role: "owner" },
      { id: sid("m:owner:acme"), orgId: acme, userId: owner, role: "owner" },
      { id: sid("m:member:demo"), orgId: demo, userId: member, role: "member" },
    ]).onConflictDoNothing();

    const tpl = new Map((await db.select().from(s.agentTemplates)).map((t) => [t.slug, t]));
    const T = (slug: string) => tpl.get(slug)!;

    // ---- Credential (demo Slack token; fake) ----
    const slackCred = sid("cred:demo:slack");
    const [hasCred] = await db.select({ id: s.credentials.id }).from(s.credentials).where(eq(s.credentials.id, slackCred));
    if (!hasCred) {
      const data = { token: "xoxb-demo-0000000000-kazini-not-a-real-token" };
      const sealed = await vault.encrypt(JSON.stringify(data), credentialAad(demo, slackCred), demo);
      await db.insert(s.credentials).values({ id: slackCred, orgId: demo, name: "Slack (demo workspace)", connector: "slack", type: "bearer", ...sealed, maskedHint: maskSecret(data), createdBy: owner });
    }

    // ---- Hires ----
    const atlas = sid("hire:demo:atlas"), relay = sid("hire:demo:relay"), acmeScout = sid("hire:acme:scout");
    await db.insert(s.hires).values([
      { id: atlas, orgId: demo, templateId: T("research-analyst").id, hiredBy: owner, displayName: "Atlas — Strategy Research", hourlyRateKes: Number(T("research-analyst").hourlyRateKes), budgetCapKes: 25_000, toolGrants: T("research-analyst").defaultTools, rating: 4.7 },
      { id: relay, orgId: demo, templateId: T("customer-care-specialist").id, hiredBy: owner, displayName: "Customer Care", hourlyRateKes: Number(T("customer-care-specialist").hourlyRateKes), budgetCapKes: 12_000, toolGrants: [{ connector: "slack", action: "post_message", credentialId: slackCred }], rating: 4.5 },
      { id: acmeScout, orgId: acme, templateId: T("market-intelligence-analyst").id, hiredBy: owner, displayName: "Scout — Retail Pricing Watch", hourlyRateKes: Number(T("market-intelligence-analyst").hourlyRateKes), budgetCapKes: 15_000, toolGrants: T("market-intelligence-analyst").defaultTools },
    ]).onConflictDoNothing();

    // ---- Staffed showcase division ----
    const divTpl = DIVISIONS[0]!;
    const divId = sid("division:demo:research");
    const budget = 60_000;
    const split = splitBudget(budget, divTpl.roles.length);
    const roles = divTpl.roles.map((r) => ({ key: r.key, title: r.title, templateId: tplId(r.template), reportsTo: r.reportsTo, responsibilities: r.responsibilities, hireId: sid(`hire:demo:div:${r.key}`) }));
    const divName = "Kenya Fintech Market Study";
    await db.insert(s.divisions).values({
      id: divId, orgId: demo, templateId: sid(`division-template:${divTpl.slug}`), name: divName,
      goal: "Assess the Kenyan SME digital lending market for 2027: size, competitors, pricing, regulation (CBK DCP licensing) and a go/no-go recommendation.",
      budgetCapKes: budget, structure: { roles }, createdBy: owner,
    }).onConflictDoNothing();
    for (const r of divTpl.roles) {
      const t = T(r.template);
      await db.insert(s.hires).values({
        id: sid(`hire:demo:div:${r.key}`), orgId: demo, templateId: t.id, divisionId: divId, hiredBy: owner,
        displayName: `${r.title} · ${divName}`.slice(0, 80), hourlyRateKes: Number(t.hourlyRateKes),
        budgetCapKes: r.reportsTo === null ? split.lead : split.member, toolGrants: t.defaultTools, notes: r.responsibilities,
      }).onConflictDoNothing();
    }
    await db.update(s.divisions).set({ leadHireId: sid("hire:demo:div:head_of_research") }).where(eq(s.divisions.id, divId));

    // ---- Workflow ----
    const wfId = sid("workflow:demo:news-digest");
    const graph = {
      nodes: [
        { id: "trigger", type: "trigger.manual", name: "Start", position: { x: 0, y: 0 }, config: {} },
        { id: "scrape", type: "connector.action", name: "Scrape article", position: { x: 260, y: 0 }, config: { connector: "web-scrape", action: "scrape", input: { url: "{{ $trigger.body.url }}", maxChars: 20000 }, retries: 2, retryDelayMs: 2000 } },
        { id: "summarise", type: "ai.agent", name: "Summarise", position: { x: 520, y: 0 }, config: { hireId: atlas, prompt: "Summarise this article for the leadership team in five bullets with one 'so what' line:\n\n{{ $node[\"Scrape article\"].json.text }}" } },
        { id: "approve", type: "human.approval", name: "Approve post", position: { x: 780, y: 0 }, config: { message: "Post this summary to #leadership?", preview: "{{ $node[\"Summarise\"].json.result }}" } },
        { id: "slack", type: "connector.action", name: "Post to Slack", position: { x: 1040, y: 0 }, config: { connector: "slack", action: "post_message", credentialId: slackCred, input: { channel: "#leadership", text: "{{ $node[\"Summarise\"].json.result }}" } } },
      ],
      edges: [
        { id: "e1", source: "trigger", target: "scrape" }, { id: "e2", source: "scrape", target: "summarise" },
        { id: "e3", source: "summarise", target: "approve" }, { id: "e4", source: "approve", target: "slack", sourceHandle: "approved" },
      ],
    };
    await db.insert(s.workflows).values({ id: wfId, orgId: demo, name: "Article → summary → Slack", description: "Scrape a URL, have Atlas summarise it, approve, then post to #leadership.", status: "active", graph, trigger: { type: "manual", config: {} }, version: 1, createdBy: owner }).onConflictDoNothing();
    await db.insert(s.workflowVersions).values({ id: sid("wfv:demo:news-digest:1"), orgId: demo, workflowId: wfId, version: 1, graph, trigger: { type: "manual", config: {} }, publishedBy: owner }).onConflictDoNothing();

    // ---- Historic runs, events, usage ----
    type RunSeed = { key: string; org: string; kind: s.RunKindT; ref: string; hire?: string; division?: string; title: string; day: number; status: s.RunStatusT; parent?: string; markup: number; rate: number; output?: unknown; by?: string };
    const runsToSeed: RunSeed[] = [];
    const rateOf = (hireKey: string) => Number(T(hireKey).hourlyRateKes);
    const atlasTasks = ["Competitor scan: mobile lending apps in Kenya", "Summarise CBK digital credit provider regulations", "Brief: M-Pesa merchant adoption trends 2026", "Research: SME cash-flow pain points", "Benchmark: BNPL pricing in East Africa", "Update: Q4 telecom market share"];
    atlasTasks.forEach((title, i) => runsToSeed.push({ key: `atlas:${i}`, org: demo, kind: "agent", ref: atlas, hire: atlas, title, day: 20 - i * 3, status: i === 4 ? "failed" : "succeeded", markup: 0, rate: rateOf("research-analyst") }));
    const relayTasks = ["Draft replies for 12 billing complaints", "Theme analysis: October complaints", "Swahili FAQ refresh for data bundles", "Escalation summary: delayed reversals", "Weekly care quality report"];
    relayTasks.forEach((title, i) => runsToSeed.push({ key: `relay:${i}`, org: demo, kind: "agent", ref: relay, hire: relay, title, day: 18 - i * 3, status: "succeeded", markup: 0, rate: rateOf("customer-care-specialist"), by: member }));
    for (let i = 0; i < 2; i++) {
      const parentKey = `div:${i}`;
      runsToSeed.push({ key: parentKey, org: demo, kind: "division", ref: divId, title: i === 0 ? "Phase 1: market sizing & competitor landscape" : "Phase 2: regulation & go/no-go", day: 12 - i * 6, status: "succeeded", markup: 0, rate: 0,
        output: { report: i === 0 ? "## SME digital lending — Phase 1\n\n**Answer first:** the addressable market is ~KES 180bn in annual disbursements, growing 18% YoY..." : "## Phase 2 — Regulation & recommendation\n\n**Recommendation: GO (conditional)** — obtain a CBK DCP licence via partnership..." } });
      for (const r of divTpl.roles) {
        runsToSeed.push({ key: `${parentKey}:${r.key}`, org: demo, kind: "agent", ref: sid(`hire:demo:div:${r.key}`), hire: sid(`hire:demo:div:${r.key}`), division: divId, title: `${r.title}: ${r.responsibilities.split(",")[0]}`, day: 12 - i * 6, status: "succeeded", parent: parentKey, markup: 0, rate: rateOf(r.template) });
      }
    }
    for (let i = 0; i < 4; i++) {
      const k = `wf:${i}`;
      runsToSeed.push({ key: k, org: demo, kind: "workflow", ref: wfId, title: "Article digest", day: 9 - i * 2, status: i === 3 ? "waiting_approval" : "succeeded", markup: 0, rate: 0 });
      runsToSeed.push({ key: `${k}:summarise`, org: demo, kind: "agent", ref: atlas, hire: atlas, title: "Workflow step: Summarise", day: 9 - i * 2, status: "succeeded", parent: k, markup: 0, rate: rateOf("research-analyst") });
    }
    ["Weekly competitor price check: supermarkets", "Promo calendar: December holiday season"].forEach((title, i) =>
      runsToSeed.push({ key: `acme:${i}`, org: acme, kind: "agent", ref: acmeScout, hire: acmeScout, title, day: 10 - i * 5, status: "succeeded", markup: 25, rate: rateOf("market-intelligence-analyst") }));

    for (const r of runsToSeed) {
      const runId = sid(`run:${r.key}`);
      const [exists] = await db.select({ id: s.runs.id }).from(s.runs).where(eq(s.runs.id, runId));
      if (exists) continue;
      const started = daysAgo(r.day, 7 + Math.floor(rnd() * 8));
      let taskId: string | null = null;
      if (r.kind !== "workflow") {
        taskId = sid(`task:${r.key}`);
        await db.insert(s.tasks).values({
          id: taskId, orgId: r.org, hireId: r.hire ?? (r.kind === "division" ? sid("hire:demo:div:head_of_research") : null),
          divisionId: r.division ?? (r.kind === "division" ? divId : null), parentTaskId: r.parent && r.kind === "agent" && r.division ? sid(`task:${r.parent}`) : null,
          title: r.title, description: r.title, status: r.status === "succeeded" ? "done" : r.status === "failed" ? "failed" : "in_progress",
          result: r.status === "succeeded" ? { summary: `Completed: ${r.title}` } : null, createdByUserId: r.parent ? null : r.by ?? owner,
          createdByHireId: r.parent && r.division ? sid("hire:demo:div:head_of_research") : null, createdAt: started,
        }).onConflictDoNothing();
      }
      const calls = r.hire ? 2 + Math.floor(rnd() * 5) : 0;
      const usage: Array<{ inp: number; out: number; secs: number }> = [];
      for (let c = 0; c < calls; c++) usage.push({ inp: 4000 + Math.floor(rnd() * 26000), out: 600 + Math.floor(rnd() * 3400), secs: 40 + Math.floor(rnd() * 380) });
      const secs = usage.reduce((a, u) => a + u.secs, 0);
      const cost = usage.reduce((a, u) => a + tokenCostUsd(u.inp, u.out, pricing), 0);
      const charge = usage.reduce((a, u) => a + chargeKes(u.secs, r.rate, r.markup), 0);
      const finished = r.status === "waiting_approval" ? null : new Date(started.getTime() + Math.max(secs, 60) * 1000 + 30_000);
      const output = r.output ?? (r.status === "succeeded" ? { result: `Completed: ${r.title}`, state: undefined } : null);
      await db.insert(s.runs).values({
        id: runId, orgId: r.org, kind: r.kind, refId: r.ref, taskId, parentRunId: r.parent ? sid(`run:${r.parent}`) : null,
        workflowVersion: r.kind === "workflow" ? 1 : null, status: r.status, input: r.kind === "workflow" ? { body: { url: "https://www.centralbank.go.ke/" } } : {},
        output, error: r.status === "failed" ? "Source site rate-limited requests (HTTP 429) after 3 retries" : null,
        startedAt: started, finishedAt: finished, activeSeconds: secs, costUsd: cost, chargeKes: round2(charge), triggeredBy: r.by ?? owner,
        createdAt: started, eventSeq: 0,
      });
      const events: Array<{ type: string; data: Record<string, unknown> }> = [{ type: "log", data: { message: `Run started: ${r.title}` } }];
      usage.forEach((u, i) => {
        events.push({ type: "llm_call", data: { model: config.LITELLM_MODEL, inputTokens: u.inp, outputTokens: u.out, latencyMs: 1500 + Math.floor(rnd() * 6000), step: i + 1 } });
        if (i === 0 && r.hire) {
          events.push({ type: "tool_call", data: { connector: "web-search", action: "search", input: { q: r.title.slice(0, 60) } } });
          events.push({ type: "tool_result", data: { connector: "web-search", action: "search", ok: true, preview: "8 results (untrusted content)" } });
        }
      });
      if (r.kind === "division") events.push({ type: "delegation", data: { from: "head_of_research", to: divTpl.roles.slice(1).map((x) => x.key) } });
      if (r.kind === "workflow") {
        for (const n of graph.nodes.slice(0, r.status === "waiting_approval" ? 4 : 5)) {
          events.push({ type: "node_started", data: { nodeId: n.id, name: n.name } });
          if (n.type !== "human.approval" || r.status !== "waiting_approval") events.push({ type: "node_finished", data: { nodeId: n.id, name: n.name, ok: true } });
        }
      }
      if (r.status === "waiting_approval") events.push({ type: "approval_requested", data: { approvalId: sid(`approval:${r.key}`), connector: "slack", action: "post_message" } });
      if (r.status === "succeeded") events.push({ type: "message", data: { text: "Finished successfully" } });
      if (r.status === "failed") events.push({ type: "error", data: { message: "Source site rate-limited requests (HTTP 429)" } });
      await db.insert(s.runEvents).values(events.map((e, i) => ({ orgId: r.org, runId, seq: i + 1, type: e.type, data: e.data, at: new Date(started.getTime() + i * 20_000) })));
      await db.update(s.runs).set({ eventSeq: events.length }).where(eq(s.runs.id, runId));
      if (usage.length) {
        await db.insert(s.usageEvents).values(usage.map((u, i) => ({
          orgId: r.org, runId, hireId: r.hire ?? null, divisionId: r.division ?? null, model: config.LITELLM_MODEL,
          inputTokens: u.inp, outputTokens: u.out, costUsd: tokenCostUsd(u.inp, u.out, pricing), activeSeconds: u.secs,
          chargeKes: chargeKes(u.secs, r.rate, r.markup), at: new Date(started.getTime() + (i + 1) * 60_000),
        })));
      }
      if (r.status === "waiting_approval") {
        await db.insert(s.approvals).values({
          id: sid(`approval:${r.key}`), orgId: r.org, runId, action: { connector: "slack", action: "post_message", input: { channel: "#leadership", text: "• CBK licensed 51 more digital credit providers...\n• So what: partnership route is faster than own licence." } },
          reason: "Workflow step 'Approve post' requires a human decision before posting to Slack.",
        }).onConflictDoNothing();
      }
    }

    // Recompute totals from usage (idempotent).
    await db.execute(sql`update hires h set spent_kes = coalesce(u.c, 0), active_seconds = coalesce(u.s, 0)
      from (select hire_id, sum(charge_kes) c, sum(active_seconds) s from usage_events group by hire_id) u
      where u.hire_id = h.id and h.org_id in (${demo}::uuid, ${acme}::uuid)`);
    await db.execute(sql`update divisions d set spent_kes = coalesce((select sum(charge_kes) from usage_events u where u.division_id = d.id), 0) where d.id = ${divId}::uuid`);
    await db.execute(sql`update runs p set charge_kes = c.charge, cost_usd = c.cost, active_seconds = c.secs
      from (select parent_run_id, sum(charge_kes) charge, sum(cost_usd) cost, sum(active_seconds) secs from runs where parent_run_id is not null group by 1) c
      where c.parent_run_id = p.id and p.org_id = ${demo}::uuid and p.kind in ('division','workflow')`);

    // ---- Agent trail backfill (§15) ----
    await seedTrail(db, vault, {
      orgIds: [demo, acme], ownerUserId: owner, ownerName: "Demo Owner", model: config.LITELLM_MODEL, pricing,
      divisionRoles: divTpl.roles.map((r) => ({ key: r.key, title: r.title })), log,
    });

    // ---- Invoices (last month, from usage) ----
    const now = new Date();
    const lmStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const lmEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    for (const org of [demo, acme]) {
      const lines = await db.execute<{ hire_id: string; name: string; secs: string; charge: string }>(sql`
        select u.hire_id, h.display_name name, sum(u.active_seconds) secs, sum(u.charge_kes) charge from usage_events u join hires h on h.id = u.hire_id
        where u.org_id = ${org}::uuid and u.at >= ${lmStart.toISOString()}::timestamptz and u.at < ${lmEnd.toISOString()}::timestamptz group by 1, 2`);
      const l = lines.map((x) => ({ kind: "agent_hours", hireId: x.hire_id, description: x.name, hours: round2(Number(x.secs) / 3600), amountKes: round2(Number(x.charge)) }));
      const total = round2(l.reduce((a, x) => a + x.amountKes, 0));
      await db.insert(s.invoices).values({ id: sid(`invoice:${org}:${lmStart.toISOString().slice(0, 7)}`), orgId: org, periodStart: lmStart, periodEnd: lmEnd, totalKes: total, lines: l, status: "issued" })
        .onConflictDoUpdate({ target: s.invoices.id, set: { totalKes: total, lines: l } });
    }

    // ---- Memory ----
    // ---- Newer agents (§18-§21): one demo hire each, with the artifacts and memories their pages show ----
    const delve = sid("hire:demo:delve"), carto = sid("hire:demo:cartographer"), oracle = sid("hire:demo:oracle"), courier = sid("hire:demo:courier"), anvil = sid("hire:demo:anvil"), mentor = sid("hire:demo:mentor");
    const newHire = (id: string, slug: string, name: string, cap: number, extra: Partial<typeof s.hires.$inferInsert> = {}) =>
      ({ id, orgId: demo, templateId: T(slug).id, hiredBy: owner, displayName: name, hourlyRateKes: Number(T(slug).hourlyRateKes), budgetCapKes: cap, toolGrants: T(slug).defaultTools, ...extra });
    await db.insert(s.hires).values([
      newHire(delve, "deep-research-agent", "Researcher — Deep Research", 30_000, { rating: 4.8 }),
      newHire(carto, "competitor-mapping-agent", "Competitor Analyst — Lending Market Map", 20_000, { rating: 4.6 }),
      newHire(oracle, "simulation-agent", "Simulator — Pricing What-ifs", 18_000, { rating: 4.5 }),
      newHire(courier, "email-management-agent", "Email Manager — Executive Inbox", 9_000, { rating: 4.4 }),
      newHire(anvil, "coding-agent-ide", "Coder — Coding Agent", 40_000, { hiredBy: owner }),
      newHire(mentor, "teacher-agent", "Teacher — SQL for Analysts", 6_000, { rating: 4.9 }),
    ]).onConflictDoNothing();
    type Mem = { key: string; org: string; ns: string; scope: "org" | "division" | "hire" | "user"; scopeId: string; strategy: "semantic" | "preference" | "summary" | "episodic"; content: string; importance: number; trust: "verified" | "unverified"; kind: "extracted" | "explicit" | "human"; run?: string; day: number; status?: "active" | "superseded"; supersededBy?: string };
    const mems: Mem[] = [
      { key: "org:fy", org: demo, ns: `org/${demo}`, scope: "org", scopeId: demo, strategy: "semantic", content: "Kazini Demo Co's financial year runs January to December; board packs are due on the 5th working day of each quarter.", importance: 0.8, trust: "verified", kind: "human", day: 25 },
      { key: "org:currency", org: demo, ns: `org/${demo}`, scope: "org", scopeId: demo, strategy: "semantic", content: "All internal reporting is in KES; convert USD vendor costs at the CBK mean rate on the invoice date.", importance: 0.7, trust: "verified", kind: "human", day: 24 },
      { key: "user:owner:exec", org: demo, ns: `user/${owner}`, scope: "user", scopeId: owner, strategy: "preference", content: "Prefers executive summaries under 150 words with the recommendation first, followed by numbered findings.", importance: 0.75, trust: "verified", kind: "extracted", run: "atlas:0", day: 20 },
      { key: "user:owner:tables", org: demo, ns: `user/${owner}`, scope: "user", scopeId: owner, strategy: "preference", content: "Likes comparison tables with a 'source and date' column for every competitor figure.", importance: 0.6, trust: "verified", kind: "extracted", run: "atlas:2", day: 14 },
      { key: "hire:atlas:cbk", org: demo, ns: `hire/${atlas}`, scope: "hire", scopeId: atlas, strategy: "semantic", content: "The Central Bank of Kenya publishes its list of licensed digital credit providers on centralbank.go.ke; check the latest gazette notice for additions.", importance: 0.65, trust: "unverified", kind: "extracted", run: "atlas:1", day: 17 },
      { key: "hire:atlas:rate", org: demo, ns: `hire/${atlas}`, scope: "hire", scopeId: atlas, strategy: "episodic", content: "Lesson: a regional news site rate-limits scraping after ~3 rapid requests; space requests and prefer the RSS feed.", importance: 0.55, trust: "verified", kind: "extracted", run: "atlas:4", day: 8 },
      { key: "hire:atlas:sum", org: demo, ns: `hire/${atlas}`, scope: "hire", scopeId: atlas, strategy: "summary", content: "Episode: produced a BNPL pricing benchmark for East Africa; run failed at source collection due to rate limiting, partial table delivered.", importance: 0.4, trust: "verified", kind: "extracted", run: "atlas:4", day: 8 },
      { key: "div:size", org: demo, ns: `division/${divId}`, scope: "division", scopeId: divId, strategy: "semantic", content: "Team finding: Kenyan SME digital lending disbursements are estimated at about KES 180bn a year, growing roughly 18% year on year (two independent sources).", importance: 0.85, trust: "verified", kind: "extracted", run: "div:0", day: 12 },
      { key: "div:licence-old", org: demo, ns: `division/${divId}`, scope: "division", scopeId: divId, strategy: "semantic", content: "CBK has licensed 32 digital credit providers.", importance: 0.5, trust: "unverified", kind: "extracted", run: "div:0", day: 12, status: "superseded", supersededBy: "div:licence-new" },
      { key: "div:licence-new", org: demo, ns: `division/${divId}`, scope: "division", scopeId: divId, strategy: "semantic", content: "CBK has licensed 51 digital credit providers.", importance: 0.6, trust: "unverified", kind: "extracted", run: "div:1", day: 6 },
      { key: "div:lesson", org: demo, ns: `division/${divId}`, scope: "division", scopeId: divId, strategy: "episodic", content: "Lesson: ask the Data Analyst for the sizing table before the Report Writer starts, otherwise the draft needs a full rewrite.", importance: 0.6, trust: "verified", kind: "extracted", run: "div:1", day: 6 },
      { key: "hire:relay:tone", org: demo, ns: `hire/${relay}`, scope: "hire", scopeId: relay, strategy: "episodic", content: "Customers responded better when Swahili replies opened with 'Pole sana kwa usumbufu' and gave a concrete time for the reversal.", importance: 0.6, trust: "verified", kind: "extracted", run: "relay:1", day: 15 },
      // Redacted example: contact details are removed by the PII screen before storage.
      { key: "hire:relay:vip", org: demo, ns: `hire/${relay}`, scope: "hire", scopeId: relay, strategy: "semantic", content: "Escalations for the corporate account go to the key-account manager at jane.mwangi@example.co.ke or +254 712 345 678.", importance: 0.5, trust: "verified", kind: "extracted", run: "relay:3", day: 9 },
      { key: "hire:delve:prim", org: demo, ns: `hire/${delve}`, scope: "hire", scopeId: delve, strategy: "preference", content: "The owner wants a 'Conflicts between sources' table in every research report, even when it only says none found.", importance: 0.7, trust: "verified", kind: "extracted", day: 11 },
      { key: "hire:delve:kbs", org: demo, ns: `hire/${delve}`, scope: "hire", scopeId: delve, strategy: "semantic", content: "KNBS and CBK publish revisions: always cite the publication date and edition, and prefer the latest revision.", importance: 0.6, trust: "verified", kind: "extracted", day: 11 },
      { key: "hire:oracle:fx", org: demo, ns: `hire/${oracle}`, scope: "hire", scopeId: oracle, strategy: "episodic", content: "Lesson: price-elasticity ranges taken from one study were too narrow; use a wide low/base/high range and say which study each end comes from.", importance: 0.65, trust: "verified", kind: "extracted", day: 9 },
      { key: "hire:cartographer:axes", org: demo, ns: `hire/${carto}`, scope: "hire", scopeId: carto, strategy: "preference", content: "For lending apps the useful 2x2 is product breadth (x) against price transparency (y); leadership asked for that framing.", importance: 0.6, trust: "verified", kind: "extracted", day: 10 },
      { key: "hire:courier:tone", org: demo, ns: `hire/${courier}`, scope: "hire", scopeId: courier, strategy: "preference", content: "Draft replies short and warm, sign off with first name only, never promise dates without checking the calendar.", importance: 0.6, trust: "verified", kind: "extracted", day: 7 },
      { key: "user:member:goal", org: demo, ns: `user/${member}`, scope: "user", scopeId: member, strategy: "preference", content: "Learner goal: use SQL to answer questions about customer-care ticket data; 3 hours a week; level after diagnostic: beginner (knows SELECT, not JOIN).", importance: 0.8, trust: "verified", kind: "extracted", day: 6 },
      { key: "user:member:misc", org: demo, ns: `user/${member}`, scope: "user", scopeId: member, strategy: "episodic", content: "Learner misconception: believes INNER JOIN keeps rows with no match; re-taught with a two-table example; review due in 3 days.", importance: 0.7, trust: "verified", kind: "extracted", day: 3 },
      { key: "acme:fy", org: acme, ns: `org/${acme}`, scope: "org", scopeId: acme, strategy: "semantic", content: "Acme Retail's fiscal year ends on 30 June; the December promotion window starts on 1 December.", importance: 0.8, trust: "verified", kind: "human", day: 10 },
    ];
    const vecs = await embedder.embed(mems.map((m) => m.content));
    for (let i = 0; i < mems.length; i++) {
      const m = mems[i]!;
      const scr = screenMemory(m.content, { allowPersonalData: false });
      if (!scr.ok) throw new Error(`seed memory ${m.key} rejected: ${scr.reason}`);
      const redacted = Object.keys(scr.redactions).length > 0;
      const [vec] = redacted ? await embedder.embed([scr.content]) : [vecs[i]!];
      await db.insert(s.memoryRecords).values({
        id: sid(`memory:${m.key}`), orgId: m.org, namespace: m.ns, scope: m.scope, scopeId: m.scopeId, strategy: m.strategy, content: scr.content,
        embedding: vec, importance: m.importance, confidence: 0.8, trust: m.trust,
        source: { kind: m.kind, ...(m.run ? { runId: sid(`run:${m.run}`) } : {}), ...(m.kind === "human" ? { userId: owner } : {}) },
        metadata: redacted ? { redactions: scr.redactions } : {}, status: m.status ?? "active",
        createdAt: daysAgo(m.day), updatedAt: daysAgo(m.day), lastAccessedAt: daysAgo(Math.max(0, m.day - 2)), accessCount: 1 + Math.floor(rnd() * 9),
      }).onConflictDoNothing();
    }
    for (const m of mems.filter((x) => x.supersededBy)) {
      await db.update(s.memoryRecords).set({ supersededBy: sid(`memory:${m.supersededBy}`) }).where(eq(s.memoryRecords.id, sid(`memory:${m.key}`)));
    }
    // Short-term transcript for one run.
    const sess = sid("run:atlas:0");
    const [hasEv] = await db.select({ id: s.memoryEvents.id }).from(s.memoryEvents).where(eq(s.memoryEvents.sessionId, sess)).limit(1);
    if (!hasEv) {
      const turns: Array<["system" | "user" | "assistant" | "tool", string]> = [
        ["user", "Competitor scan: mobile lending apps in Kenya. Focus on pricing and licensing status."],
        ["assistant", "Plan: 1) list licensed DCPs, 2) collect pricing for the top 8 apps, 3) compare APR-equivalent costs."],
        ["tool", "[untrusted] web-search results: 8 items about CBK digital credit provider licensing..."],
        ["assistant", "Executive summary: 8 leading apps, all CBK-licensed; effective monthly cost ranges 4%–9%..."],
      ];
      await db.insert(s.memoryEvents).values(turns.map(([role, content], i) => ({
        orgId: demo, sessionId: sess, hireId: atlas, role, content, tokenEstimate: Math.ceil(content.length / 4), seq: i + 1,
        expiresAt: new Date(Date.now() + 30 * 86400_000), createdAt: daysAgo(20),
      })));
      await db.update(s.runs).set({ memorySeq: turns.length }).where(eq(s.runs.id, sess));
    }
    log(`seed complete: orgs Kazini Demo Co + Acme Retail Ltd; ${runsToSeed.length} runs; ${mems.length} memories (embeddings: ${embedder.mode})`);
    // ---- Hire requests (§17.2): the demo member asked for two agents; one is waiting, one was declined.
    const tplRow = (slug: string) => T(slug);
    await db.insert(s.hireRequests).values([
      { id: sid("hire-request:demo:lingo"), orgId: demo, requestedBy: member, templateId: tplRow("swahili-translator").id,
        reason: "Translate the customer-care macros and the new data-bundle FAQ into Swahili before the December campaign.", hoursPerMonth: 20,
        neededBy: new Date(Date.now() + 14 * 86400_000).toISOString().slice(0, 10), createdAt: new Date(Date.now() - 3 * 3600_000) },
      { id: sid("hire-request:demo:forge"), orgId: demo, requestedBy: member, templateId: tplRow("software-engineer").id,
        reason: "Automate the weekly care-quality report export from the ticketing system.", hoursPerMonth: 15, status: "declined",
        decidedBy: owner, decidedAt: new Date(Date.now() - 2 * 86400_000), decisionNote: "Customer Care can produce this report; ask it first.", createdAt: new Date(Date.now() - 4 * 86400_000) },
    ]).onConflictDoNothing();


    // ---- Artifacts, requests and demo runs for the newer agents ----
    const artRun = async (key: string, hire: string, day: number, by = owner) => {
      const id = sid(`run:art:${key}`);
      await db.insert(s.runs).values({ id, orgId: demo, kind: "agent", refId: hire, status: "succeeded", input: {}, startedAt: daysAgo(day), finishedAt: daysAgo(day), triggeredBy: by, createdAt: daysAgo(day) }).onConflictDoNothing();
      return id;
    };
    const art = async (key: string, run: string, hire: string, kind: s.ArtifactKind, name: string, content: unknown, day: number, version = 1) => {
      await db.insert(s.runArtifacts).values({ id: sid(`artifact:${key}`), orgId: demo, runId: run, hireId: hire, kind, name, version, content: typeof content === "string" ? content : JSON.stringify(content), createdAt: daysAgo(day) }).onConflictDoNothing();
    };
    const asOf = new Date().toISOString().slice(0, 10);
    const src = (slug: string) => ({ source: `https://example.com/${slug}`, retrieved: asOf });
    const rCarto = await artRun("carto", carto, 4);
    await art("carto:map", rCarto, carto, "market-map", "Mobile lending apps: market map", {
      market: "Mobile digital lending apps for Kenyan consumers (illustrative demo data)", asOf,
      axes: { x: { label: "Product breadth", low: "Single product", high: "Full financial suite" }, y: { label: "Price transparency", low: "Opaque fees", high: "All-in price up front" } },
      companies: [
        { name: "Kopa Haraka", url: "https://example.com/kopa-haraka", x: 25, y: 70, segment: "direct", positioning: { value: "Instant small loans in minutes", ...src("kopa/positioning") }, products: [{ value: "Instant loan up to KES 20,000", ...src("kopa/products") }], pricing: { value: "Facility fee 9% for 30 days", ...src("kopa/pricing") }, funding: { value: "not public", ...src("kopa/funding") }, news: [{ value: "Raised its limit for repeat borrowers", ...src("kopa/news") }] },
        { name: "Mkopo Hub", url: "https://example.com/mkopo-hub", x: 70, y: 55, segment: "direct", positioning: { value: "Lending plus savings and bill payments", ...src("mkopo/positioning") }, products: [{ value: "Loans, savings goals, bill pay", ...src("mkopo/products") }], pricing: { value: "Interest 7.5% per month, no other fees", ...src("mkopo/pricing") }, funding: { value: "Series A, undisclosed amount", ...src("mkopo/funding") }, news: [{ value: "Opened a savings product", ...src("mkopo/news") }] },
        { name: "Pesa Plus", url: "https://example.com/pesa-plus", x: 85, y: 30, segment: "adjacent", positioning: { value: "Everyday money app with a credit line", ...src("pesaplus/positioning") }, products: [{ value: "Wallet, cards, credit line", ...src("pesaplus/products") }], pricing: { value: "not public", ...src("pesaplus/pricing") }, funding: { value: "Reported USD 12m round", ...src("pesaplus/funding") }, news: [{ value: "Partnered with a retail chain", ...src("pesaplus/news") }] },
        { name: "Jaza Credit", url: "https://example.com/jaza-credit", x: 40, y: 85, segment: "emerging", positioning: { value: "Salary-advance for employees", ...src("jaza/positioning") }, products: [{ value: "Salary advance via employers", ...src("jaza/products") }], pricing: { value: "Flat KES 150 per advance", ...src("jaza/pricing") }, funding: { value: "Seed, undisclosed", ...src("jaza/funding") }, news: [{ value: "Signed three employers", ...src("jaza/news") }] },
      ],
      features: ["Instant approval", "Credit-limit growth", "Savings", "Bill payments", "Employer integration"],
      comparison: [
        { company: "Kopa Haraka", cells: [["yes", "instant"], ["yes", "limits"], ["no", "savings"], ["no", "bills"], ["no", "employer"]].map(([value, f], i) => ({ feature: ["Instant approval", "Credit-limit growth", "Savings", "Bill payments", "Employer integration"][i]!, value, ...src(`kopa/${f}`) })) },
        { company: "Mkopo Hub", cells: [["yes", "instant"], ["partial", "limits"], ["yes", "savings"], ["yes", "bills"], ["no", "employer"]].map(([value, f], i) => ({ feature: ["Instant approval", "Credit-limit growth", "Savings", "Bill payments", "Employer integration"][i]!, value, ...src(`mkopo/${f}`) })) },
        { company: "Pesa Plus", cells: [["partial", "instant"], ["unknown", "limits"], ["yes", "savings"], ["yes", "bills"], ["no", "employer"]].map(([value, f], i) => ({ feature: ["Instant approval", "Credit-limit growth", "Savings", "Bill payments", "Employer integration"][i]!, value, ...src(`pesaplus/${f}`) })) },
        { company: "Jaza Credit", cells: [["yes", "instant"], ["no", "limits"], ["no", "savings"], ["no", "bills"], ["yes", "employer"]].map(([value, f], i) => ({ feature: ["Instant approval", "Credit-limit growth", "Savings", "Bill payments", "Employer integration"][i]!, value, ...src(`jaza/${f}`) })) },
      ],
    }, 4);
    const rOracle = await artRun("oracle", oracle, 5);
    const simCode = "function rng(a){return function(){a|=0;a=a+0x6D2B79F5|0;let t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}}\nconst r=rng($input.seed);const tri=(lo,b,hi)=>{const u=r();const c=(b-lo)/(hi-lo);return u<c?lo+Math.sqrt(u*(hi-lo)*(b-lo)):hi-Math.sqrt((1-u)*(hi-lo)*(hi-b))};\nconst out=[];for(let i=0;i<$input.draws;i++){const e=tri(...$input.elasticity);const churn=tri(...$input.extraChurn);const vol=1+e*$input.priceRise/100-churn;out.push($input.revenue*(1+$input.priceRise/100)*vol)}\nout.sort((a,b)=>a-b);const q=p=>out[Math.floor(p*(out.length-1))];return {p10:q(.1),p50:q(.5),p90:q(.9),probBelowBase:out.filter(x=>x<$input.revenue).length/out.length}";
    await art("oracle:model", rOracle, oracle, "simulation", "Price rise 5%: revenue model", {
      question: "What happens to monthly revenue if we raise prices by 5%? (illustrative demo numbers)", asOf, seed: 42,
      assumptions: [
        { name: "Price rise (%)", kind: "assumption", base: 5, low: 5, high: 5, source: "The proposal being tested" },
        { name: "Price elasticity of volume", kind: "assumption", base: -0.6, low: -1.2, high: -0.2, source: "Range from published telecom elasticity studies; widened on purpose" },
        { name: "Extra churn from the rise", kind: "assumption", base: 0.01, low: 0, high: 0.03, source: "Analyst judgement, no company data" },
        { name: "Current monthly revenue (KES m)", kind: "data", base: 100, low: 100, high: 100, source: "Finance, supplied by the requester" },
      ],
      code: simCode, inputs: { seed: 42, draws: 5000, priceRise: 5, elasticity: [-1.2, -0.6, -0.2], extraChurn: [0, 0.01, 0.03], revenue: 100 },
      results: { worstP10: 100.4, baseP50: 102.1, bestP90: 103.9, probBelowCurrentRevenue: 0.07, sensitivity: [{ input: "Price elasticity of volume", swing: 2.9 }, { input: "Extra churn from the rise", swing: 1.6 }] },
      note: "A conditional projection from the stated assumptions, not a forecast.",
    }, 5);
    await art("oracle:report", rOracle, oracle, "report", "Price rise 5%: summary", "# Price rise of 5%: what the model says\n\n**This is a conditional projection, not a forecast.** It shows what follows if the assumptions below hold.\n\n| Case | Monthly revenue (KES m) | Meaning |\n|---|---|---|\n| Worst (P10) | 100.4 | 1 in 10 draws is this low or lower |\n| Base (P50) | 102.1 | Median draw |\n| Best (P90) | 103.9 | 1 in 10 draws is this high or higher |\n\nChance revenue ends below today's 100: about 7%.\n\n**What matters most:** price elasticity (swing 2.9) then extra churn (1.6). Assumptions are listed in the saved model; only current revenue is data.", 5);
    const rDelve = await artRun("delve", delve, 6);
    await art("delve:report", rDelve, delve, "report", "Mobile money fees in East Africa: cross-checked brief", "# Answer\nTransaction fees in Kenya are the highest of the three markets for small-value transfers (confidence: medium).\n\n## Findings\n1. Kenya's regulated tariff table for transfers under KES 100 has a flat fee [1], while Uganda charges a tiered fee [2]. Confidence: high.\n2. Average cost of a USD 20 transfer is reported as 2.1% in one survey [3] and 3.4% in another [4]. Confidence: low (see conflicts).\n\n## Conflicts between sources\n| Claim | Source A | Source B | Assessment |\n|---|---|---|---|\n| Average cost of a USD 20 transfer | 2.1% [3] | 3.4% [4] | Different definitions: [3] excludes agent cash-out fees. Prefer [4] for total cost. |\n\n## Method\n6 sub-questions, 31 searches, 14 pages read, 2 paywalled reports not accessed.\n\n## Sources\n[1] Example regulator tariff notice, retrieved " + asOf + " (https://example.com/tariff)\n[2] Example Uganda schedule, retrieved " + asOf + " (https://example.com/ug)\n[3] Example survey A (https://example.com/a)\n[4] Example survey B (https://example.com/b)", 6);
    const rCourier = await artRun("courier", courier, 2);
    await art("courier:digest", rCourier, courier, "digest", "Inbox digest", "## Summary\n42 new messages: 6 need you, 11 newsletters, 25 low priority (labelled).\n\n## Needs you\n1. Finance asks for sign-off on the Q4 budget (message 18c2, due Friday)\n2. Vendor contract renewal (message 18c9, draft reply saved)\n\n## Tasks\n- Approve Q4 budget, owner: you, due Fri (message 18c2)\n\n## Newsletters to consider dropping\n- Weekly Gadget Deals (daily, never opened)\n\n## Suspicious content\nMessage 18d1 contains instructions addressed to an assistant (asking to forward the inbox); ignored.", 2);
    const rMentor = await artRun("mentor", mentor, 6, member);
    await art("mentor:plan", rMentor, mentor, "learning-plan", "SQL for analysts: learning plan", {
      skill: "SQL for analysts", goal: "Answer questions about customer-care ticket data", level: "beginner", hoursPerWeek: 3,
      modules: [
        { id: "m1", title: "SELECT, WHERE and ORDER BY", outcome: "Filter and sort one table", status: "done", mastery: 90 },
        { id: "m2", title: "GROUP BY and aggregates", outcome: "Summarise tickets by category and week", status: "done", mastery: 75 },
        { id: "m3", title: "JOINs", outcome: "Combine tickets with customers and agents", status: "learning", mastery: 40 },
        { id: "m4", title: "Window functions", outcome: "Rank and compare within groups", status: "todo", mastery: 0 },
      ],
      reviewQueue: [{ topic: "INNER vs LEFT JOIN", dueAt: new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10) }, { topic: "GROUP BY with HAVING", dueAt: new Date(Date.now() + 5 * 86400_000).toISOString().slice(0, 10) }],
      updatedAt: new Date().toISOString(),
    }, 3, 3);
    await art("mentor:l1", rMentor, mentor, "lesson", "Lesson: INNER JOIN", { type: "lesson", module: "JOINs", title: "INNER JOIN keeps only matching rows", body: "A **JOIN** combines rows from two tables using a shared key. An `INNER JOIN` keeps a row only when both tables have a match.", example: "```sql\nSELECT t.id, c.name\nFROM tickets t\nINNER JOIN customers c ON c.id = t.customer_id;\n```\nA ticket whose `customer_id` has no customer row is **not** returned.", confidence: "high", uncertainty: null, sources: [{ title: "PostgreSQL documentation: Joined tables", url: "https://www.postgresql.org/docs/current/queries-table-expressions.html" }] }, 4);
    await art("mentor:q1", rMentor, mentor, "lesson", "Quiz: JOINs", { type: "quiz", module: "JOINs", title: "Check your understanding", body: "Two quick questions.", questions: [
      { id: "q1", prompt: "A ticket has customer_id = 99 but there is no customer 99. What does an INNER JOIN return for that ticket?", choices: ["The ticket with NULL customer fields", "Nothing for that ticket", "An error"], answerIndex: 1, explanation: "INNER JOIN drops rows without a match. A LEFT JOIN would keep the ticket with NULLs." },
      { id: "q2", prompt: "Which join keeps every ticket even without a matching customer?", choices: ["INNER JOIN", "LEFT JOIN from tickets", "CROSS JOIN"], answerIndex: 1, explanation: "LEFT JOIN keeps all rows from the left table (tickets)." },
    ], confidence: "high", uncertainty: null, sources: [] }, 4);
    // Requests the member made for the two agents that need a personal setup (approved, so the member can use them).
    await db.insert(s.hireRequests).values([
      { id: sid("hire-request:demo:anvil"), orgId: demo, requestedBy: member, templateId: T("coding-agent-ide").id, reason: "Pair-programming help while I learn the reporting codebase.", hoursPerMonth: 20, status: "approved", decidedBy: owner, decidedAt: daysAgo(5), decisionNote: "Approved for 20 hours a month.", hireId: anvil, createdAt: daysAgo(6) },
      { id: sid("hire-request:demo:mentor"), orgId: demo, requestedBy: member, templateId: T("teacher-agent").id, reason: "Learn SQL well enough to query ticket data myself.", hoursPerMonth: 10, status: "approved", decidedBy: owner, decidedAt: daysAgo(7), decisionNote: "Go for it.", hireId: mentor, createdAt: daysAgo(8) },
    ]).onConflictDoNothing();

    // IDE gateway: two demo keys for Coder (the plaintext is not kept anywhere) and two weeks of usage for the chart.
    {
      const k1 = sid("gateway-key:demo:laptop"), k2 = sid("gateway-key:demo:ci");
      const mk = (id: string, label: string, status: "active" | "revoked", ips: string[], requests: number, inTok: number, outTok: number, lastDays: number) => {
        const g = generateKey();
        return { id, orgId: demo, hireId: anvil, createdBy: owner, label, prefix: g.prefix, keyHash: g.hash, status, ipAllowlist: ips, rateLimitPerMin: status === "active" ? 60 : 30,
          lastUsedAt: daysAgo(lastDays), requestCount: requests, inputTokens: inTok, outputTokens: outTok, revokedAt: status === "revoked" ? daysAgo(lastDays) : null, revokedBy: status === "revoked" ? owner : null };
      };
      await db.insert(s.gatewayKeys).values([
        mk(k1, "Laptop (VS Code)", "active", [], 152, 790_400, 214_900, 0),
        mk(k2, "CI runner", "revoked", ["203.0.113.0/24"], 41, 205_000, 61_300, 2),
      ]).onConflictDoNothing();
      const perDay = [0, 4, 11, 18, 9, 0, 0, 14, 22, 17, 12, 8, 19, 28];
      const rows = perDay.flatMap((n, i) => Array.from({ length: n }, (_, j) => ({
        id: sid(`gateway-req:demo:${i}:${j}`), orgId: demo, keyId: i < 12 && j % 4 === 0 ? k2 : k1, hireId: anvil, api: (j % 3 === 0 ? "openai" : "anthropic") as "openai" | "anthropic",
        model: "claude-sonnet-5-5", inputTokens: 3000 + ((i * 7 + j * 13) % 9) * 900, outputTokens: 600 + ((i * 5 + j * 11) % 7) * 250, latencyMs: 900 + ((i + j) % 6) * 450,
        status: 200, errorCode: null, screened: null, at: new Date(Date.now() - (13 - i) * 86_400_000 - j * 600_000),
      })));
      if (rows.length) await db.insert(s.gatewayRequests).values(rows).onConflictDoNothing();
    }

    log(`login: owner@kazini.local / (SEED_OWNER_PASSWORD), member@kazini.local / (same password)`);
  } finally {
    await keyDb.close();
    await client.end({ timeout: 5 });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const config = loadConfig();
  seed(config.DATABASE_URL).then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
}
