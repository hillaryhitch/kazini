/**
 * In-browser mock of the Kazini public API (§6, §14.5). Same routes, same JSON shapes.
 * Enabled with NEXT_PUBLIC_KZ_MOCK=1. State lives in memory for the page session;
 * the mock "session" and current org persist in localStorage so reloads stay signed in.
 */
import { can, permissionsFor, stripFinancial, type Permission, type Role } from "@kazini/shared";
import { budgetHoursOf } from "../adapters";
import type {
  ActivityItem, Approval, AuthProvider, BillingSummary, Dashboard, Division, DivisionDetail, Hire, HireDetail, HireRequest, Me, MemoryRecord,
  Run, RunEventRecord, RunDetail, Task, Workflow, Credential, SpendLine, AgentTemplate, Member, MemoryPolicyT, Artifact, Connection, ImportedAgent, GatewayKey, LessonTurn, LearningPlan,
} from "../types";
import * as F from "./fixtures";
import { CONNECTORS } from "./connectors";
import { MEMORIES, MEMORY_POLICY, computeHealth } from "./memory";

export class MockHttpError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message); }
}

const clone = <T,>(x: T): T => structuredClone(x);
const db = {
  orgs: clone(F.ORGS),
  members: clone(F.MEMBERS),
  templates: clone(F.TEMPLATES) as AgentTemplate[],
  divisionTemplates: clone(F.DIVISION_TEMPLATES),
  hires: clone(F.HIRES) as Hire[],
  divisions: clone(F.DIVISION_RECORDS) as Array<Omit<Division, "memberCount" | "progress"> & { activeSeconds: number }>,
  tasks: clone(F.TASKS) as Task[],
  runs: clone(F.RUNS) as Run[],
  approvals: clone(F.APPROVALS) as Approval[],
  workflows: clone(F.WORKFLOWS) as Workflow[],
  credentials: clone(F.CREDENTIALS) as Credential[],
  invoices: clone(F.INVOICES),
  audit: clone(F.AUDIT),
  activity: F.seedActivity(),
  memories: clone(MEMORIES) as MemoryRecord[],
  memoryPolicy: clone(MEMORY_POLICY) as MemoryPolicyT,
  customConnectors: [] as typeof CONNECTORS,
  hireRequests: clone(F.HIRE_REQUESTS) as HireRequest[],
  events: new Map<string, RunEventRecord[]>(),
  artifacts: clone(F.ARTIFACTS) as Artifact[],
  gatewayKeys: clone(F.GATEWAY_KEYS) as GatewayKey[],
  devices: clone(F.DEVICES),
  deviceGrants: clone(F.DEVICE_GRANTS),
  devicePrompts: clone(F.DEVICE_PROMPTS),
  deviceProposals: clone(F.DEVICE_PROPOSALS),
  deviceNotes: clone(F.DEVICE_NOTES),
  deviceFiles: clone(F.DEVICE_FILES),
  desktopPolicy: clone(F.DESKTOP_POLICY),
  connections: clone(F.CONNECTIONS) as Connection[],
  imports: [] as ImportedAgent[],
};

// ---------------------------------------------------------------- session
const LS_AUTH = "kz_mock_auth";
const LS_ORG = "kz_mock_org";
const ls = () => (typeof window !== "undefined" ? window.localStorage : null);
function session() {
  if (ls()?.getItem(LS_AUTH) !== "1") throw new MockHttpError(401, "unauthenticated", "Sign in to continue.");
  const orgId = ls()?.getItem(LS_ORG) ?? F.ORGS[0]!.id;
  const membership = F.MEMBERSHIPS.find((m) => m.orgId === orgId) ?? F.MEMBERSHIPS[0]!;
  return { orgId: membership.orgId, role: membership.role as Role };
}
function need(p: Permission) {
  const s = session();
  if (!can(s.role, p)) throw new MockHttpError(403, "forbidden", `Your role (${s.role}) can't do this. Ask an admin for the "${p}" permission.`);
  return s;
}
function me(): Me {
  const s = session();
  const org = db.orgs.find((o) => o.id === s.orgId)!;
  return { user: F.ME_USER, memberships: F.MEMBERSHIPS, org, role: s.role, permissions: permissionsFor(s.role), csrfToken: "mock-csrf" };
}

// ---------------------------------------------------------------- helpers
const now = () => new Date().toISOString();
let seq = 1000;
const uid = (p = "d00") => `00000000-0000-4000-8${p}-${String(++seq).padStart(12, "0")}`;
const list = <T,>(items: T[]) => ({ items });
const notFound = (what: string): never => { throw new MockHttpError(404, "not_found", `${what} not found.`); };
function audit(action: string, targetType: string, data: Record<string, unknown>) {
  db.audit.unshift({ id: `al_${++seq}`, actorUserId: F.ME_USER.id, actorHireId: null, actorName: F.ME_USER.name, action, targetType, targetId: null, ip: "41.90.64.12", data, at: now() });
}
function pushActivity(a: Omit<ActivityItem, "id" | "at">) {
  db.activity.unshift({ ...a, id: `act_${++seq}`, at: now() });
  db.activity = db.activity.slice(0, 60);
}
const hireById = (id: string) => db.hires.find((h) => h.id === id) ?? notFound("Hire");

function divisionSummary(d: (typeof db.divisions)[number]): Division {
  const tasks = db.tasks.filter((t) => t.divisionId === d.id && t.parentTaskId);
  return { ...d, memberCount: d.structure.roles.length, progress: { done: tasks.filter((t) => t.status === "done").length, total: tasks.length } };
}

// ---------------------------------------------------------------- events (+ memory events)
function memoryPreview(m: MemoryRecord, score: number) {
  return { id: m.id, namespace: m.namespace, scopeName: m.scopeName, strategy: m.strategy, trust: m.trust, score, preview: m.content.slice(0, 200) };
}
function withMemoryEvents(run: Run, events: RunEventRecord[]): RunEventRecord[] {
  if (run.kind === "workflow" || events.length === 0) return events;
  const scopeIds = run.kind === "division" ? [run.refId, F.ORGS[0]!.id, F.ME_USER.id] : [run.refId, hireById(run.refId).divisionId, F.ORGS[0]!.id, F.ME_USER.id];
  const pool = db.memories.filter((m) => m.status === "active" && scopeIds.includes(m.scopeId));
  const picked = pool.slice(0, 5).map((m, i) => memoryPreview(m, Math.round((0.86 - i * 0.07) * 100) / 100));
  const first = events[0]!;
  const out: RunEventRecord[] = [first, { ...first, id: first.id + "_mr", type: "memory_retrieved", data: { query: run.taskTitle ?? run.refName, topK: 8, namespaces: new Set(pool.map((m) => m.namespace)).size, results: picked } }, ...events.slice(1)];
  if (run.kind === "division" || run.inputTokens > 400_000) {
    const mid = Math.min(out.length - 1, 7);
    const at = out[mid]!.at;
    out.splice(mid, 0, { ...out[mid]!, id: out[mid]!.id + "_mc", at, type: "memory_compacted", data: { beforeTokens: 124_380, afterTokens: 31_920, turnsSummarised: 38, keptTurns: 6, summaryTokens: 2_140 } });
  }
  if (["succeeded"].includes(run.status)) {
    const last = out[out.length - 1]!;
    out.push({ ...last, id: last.id + "_mw", seq: last.seq + 1, type: "memory_written", data: { written: 3, merged: 1, superseded: run.kind === "division" ? 1 : 0, rejected: 0, redacted: run.refName === "Fraud Analyst" ? 2 : 0, strategies: { semantic: 1, summary: 1, episodic: 1 } } });
  }
  return out.map((e, i) => ({ ...e, seq: i + 1 }));
}
function eventsFor(run: Run): RunEventRecord[] {
  let evs = db.events.get(run.id);
  if (!evs) {
    const fixture = F.RUNS.find((r) => r.id === run.id);
    evs = fixture ? withMemoryEvents(run, F.buildEvents(fixture)) : [];
    db.events.set(run.id, evs);
  }
  return evs;
}

// ---------------------------------------------------------------- streaming
type StreamMsg = { type: "event"; event: RunEventRecord } | { type: "status"; status: Run["status"] } | { type: "end"; status: Run["status"]; error?: string | null };
const subscribers = new Map<string, Set<(m: StreamMsg) => void>>();
export function mockSubscribe(runId: string, cb: (m: StreamMsg) => void): () => void {
  const set = subscribers.get(runId) ?? new Set();
  set.add(cb); subscribers.set(runId, set);
  ensureTicker();
  return () => { set.delete(cb); };
}
function emit(runId: string, type: RunEventRecord["type"], data: Record<string, unknown>) {
  const run = db.runs.find((r) => r.id === runId);
  if (!run) return;
  const evs = eventsFor(run);
  const e: RunEventRecord = { id: `ev_live_${++seq}`, runId, seq: (evs[evs.length - 1]?.seq ?? 0) + 1, type, data, at: now() };
  evs.push(e);
  if (type === "llm_call") {
    const i = Number(data.inputTokens ?? 0), o = Number(data.outputTokens ?? 0);
    run.inputTokens += i; run.outputTokens += o; run.costUsd = Math.round((run.costUsd + (i * 2 + o * 10) / 1e6) * 10000) / 10000;
  }
  subscribers.get(runId)?.forEach((cb) => cb({ type: "event", event: e }));
}
function setStatus(runId: string, status: Run["status"]) {
  const run = db.runs.find((r) => r.id === runId);
  if (!run) return;
  run.status = status;
  if (["succeeded", "failed", "cancelled", "budget_exhausted"].includes(status)) run.finishedAt = now();
  subscribers.get(runId)?.forEach((cb) => cb({ type: "status", status }));
}
const llm = (i: number, o: number, preview: string) => ({ model: "claude-sonnet-5-5", inputTokens: i, outputTokens: o, latencyMs: 1800 + Math.round(Math.random() * 1600), costUsd: Math.round(((i * 2 + o * 10) / 1e6) * 10000) / 10000, preview });

// Live ticker: makes the running division and Fraud Analyst feel alive.
const LIVE_SCRIPT: Array<() => void> = [
  () => { emit(F.ids.run(1), "tool_call", { hireId: F.ids.hire(2), hireName: "Scout", tool: "web-scrape.read", connector: "web-scrape", action: "read", input: { url: "https://www.businessdailyafrica.com/bd/markets" }, callId: `l${seq}` }); act(2, "tool_call", "Reading Business Daily coverage of merchant lenders"); },
  () => { emit(F.ids.run(1), "llm_call", llm(31_200, 1_900, "Comparing tenor and fees across 5 lenders: 7–30 day advances, 1.2%–4.5% fees…")); },
  () => { emit(F.ids.run(1), "message", { from: "Scout", fromHireId: F.ids.hire(2), to: "Pilot", text: "Five active lenders in the three towns. Two are supplier-embedded (FMCG distributors); none repay from till receipts automatically. That is our wedge." }); act(2, "message", "Found 5 competitors; none repay automatically from tills"); setActivity(2, "idle", null); },
  () => { emit(F.ids.run(1), "tool_call", { hireId: F.ids.hire(4), hireName: "Data Analyst", tool: "postgres.query", connector: "postgres", action: "query", input: { sql: "select width_bucket(turnover_kes, 0, 1000000, 20) b, count(*) from till_turnover where town = any($1) group by 1", params: [["Kisumu", "Nakuru", "Eldoret"]] }, callId: `l${seq}` }); act(4, "tool_call", "Querying the turnover distribution tails"); },
  () => { emit(F.ids.run(1), "tool_result", { hireId: F.ids.hire(4), hireName: "Data Analyst", callId: `l${seq - 1}`, ok: true, durationMs: 1340, output: { rows: 20, eligibleMerchants: 48_210 } }); },
  () => { emit(F.ids.run(1), "delegation", { fromHireId: F.ids.hire(1), fromName: "Pilot", toHireId: F.ids.hire(5), toName: "Finance", roleKey: "finance", title: "Size the addressable market" }); act(1, "delegation", "Delegated \"Size the addressable market\" to Finance"); setActivity(5, "working", "Size the addressable market"); moveTask("Size the addressable market", "in_progress"); },
  () => { emit(F.ids.run(1), "llm_call", llm(26_800, 2_400, "Finance: 48,210 eligible merchants × median advance KES 41k × 9 cycles/yr ≈ KES 17.8bn TAM…")); act(5, "llm_call", "Working through TAM and SAM scenarios"); },
  () => { emit(F.ids.run(6), "tool_call", { tool: "postgres.query", connector: "postgres", action: "query", input: { sql: "select msisdn, swap_at from sim_swap_alerts where batch_id = $1 and score > 70", params: ["8821"] }, callId: `t${seq}` }); act(7, "tool_call", "Pulled 46 high-score alerts from batch #8821", { kind: "hire", id: F.ids.hire(7), name: "Fraud Analyst" }); },
  () => { emit(F.ids.run(1), "message", { from: "Finance", fromHireId: F.ids.hire(5), to: "Pilot", text: "TAM ≈ KES 17.8bn, SAM (smartphone + 6 months till history) ≈ KES 9.4bn. Clears the KES 8bn bar." }); act(5, "message", "TAM ≈ KES 17.8bn; SAM ≈ KES 9.4bn"); },
  () => { emit(F.ids.run(1), "memory_written", { written: 2, merged: 0, superseded: 0, rejected: 0, redacted: 0, strategies: { semantic: 2 } }); act(1, "memory_written", "Saved 2 facts to the division's shared memory"); },
  () => { emit(F.ids.run(1), "llm_call", llm(34_000, 1_200, "Review: sizing accepted. Waiting on compliance before drafting the brief.")); setActivity(4, "idle", null); },
];
function act(hireN: number, type: ActivityItem["type"], summary: string, ref?: ActivityItem["ref"]) {
  const h = db.hires.find((x) => x.id === F.ids.hire(hireN));
  if (!h) return;
  pushActivity({ type, actor: { kind: "hire", id: h.id, name: h.displayName, templateId: h.templateId }, summary, ref: ref ?? { kind: "division", id: F.ids.div(1), name: "Merchant working-capital opportunity" } });
}
function setActivity(hireN: number, a: Hire["activity"], title: string | null) {
  const h = db.hires.find((x) => x.id === F.ids.hire(hireN));
  if (h) { h.activity = a; h.currentTaskTitle = title; h.updatedAt = now(); }
}
function moveTask(title: string, status: Task["status"]) {
  const t = db.tasks.find((x) => x.title === title);
  if (t) { t.status = status; t.updatedAt = now(); }
}
let ticker: ReturnType<typeof setInterval> | null = null;
let tick = 0;
function ensureTicker() {
  if (ticker || typeof window === "undefined") return;
  if (window.location.search.includes("still=1")) return;
  ticker = setInterval(() => {
    if (tick >= LIVE_SCRIPT.length) { clearInterval(ticker!); return; }
    LIVE_SCRIPT[tick++]!();
    const d = db.divisions[0]!;
    d.spentKes = Math.round(d.spentKes + 40 + Math.random() * 60);
    d.activeSeconds += 4;
  }, 4200);
}

// ---------------------------------------------------------------- simulations
function simulateAgentRun(run: Run, hire: Hire, task: Task) {
  const steps: Array<[number, () => void]> = [
    [600, () => { setStatus(run.id, "running"); run.startedAt = now(); hire.activity = "working"; hire.currentTaskTitle = task.title; task.status = "in_progress"; emit(run.id, "log", { level: "info", message: `${hire.displayName} picked up the task.` }); }],
    [900, () => { const ms = db.memories.filter((m) => m.status === "active" && [hire.id, hire.divisionId, F.ORGS[0]!.id, F.ME_USER.id].includes(m.scopeId)).slice(0, 4); emit(run.id, "memory_retrieved", { query: task.title, topK: 8, namespaces: 3, results: ms.map((m, i) => memoryPreview(m, Math.round((0.84 - i * 0.08) * 100) / 100)) }); }],
    [1600, () => emit(run.id, "llm_call", llm(14_200, 1_100, `Plan for "${task.title}": gather data, analyse, summarise.`))],
    [1800, () => { const g = hire.toolGrants[0]; if (g) emit(run.id, "tool_call", { tool: `${g.connector}.${g.action}`, connector: g.connector, action: g.action, input: { query: task.title }, callId: "s1" }); }],
    [1400, () => emit(run.id, "tool_result", { callId: "s1", ok: true, durationMs: 870, output: { results: 7 } })],
    [2000, () => emit(run.id, "llm_call", llm(22_400, 2_600, "Drafting findings with supporting numbers…"))],
    [1600, () => emit(run.id, "message", { from: hire.displayName, text: `Finished "${task.title}". Summary saved to the task.` })],
    [700, () => { emit(run.id, "memory_written", { written: 2, merged: 1, superseded: 0, rejected: 0, redacted: 0, strategies: { summary: 1, episodic: 1 } }); }],
    [500, () => {
      run.activeSeconds = 14; run.chargeKes = Math.round((14 / 3600) * hire.template.hourlyRateKes * 100) / 100;
      hire.spentKes = Math.round((hire.spentKes + run.chargeKes) * 100) / 100; hire.activeSeconds += 14; hire.activity = "idle"; hire.currentTaskTitle = null;
      task.status = "done"; task.result = { summary: "Completed. Key findings attached." };
      setStatus(run.id, "succeeded");
      pushActivity({ type: "message", actor: { kind: "hire", id: hire.id, name: hire.displayName, templateId: hire.templateId }, summary: `Finished "${task.title}"`, ref: { kind: "hire", id: hire.id, name: hire.displayName } });
    }],
  ];
  let t = 0;
  for (const [delay, fn] of steps) { t += delay; setTimeout(fn, t); }
}

function simulateWorkflowRun(run: Run, wf: Workflow) {
  const { nodes, edges } = wf.graph;
  const trigger = nodes.find((n) => n.type.startsWith("trigger.")) ?? nodes[0];
  const order: string[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id); order.push(id);
    const node = nodes.find((n) => n.id === id);
    let outs = edges.filter((e) => e.source === id);
    if (node?.type === "logic.if") outs = outs.filter((e) => e.sourceHandle === "true");
    if (node?.type === "logic.switch") outs = outs.slice(0, 1);
    for (const e of outs) visit(e.target);
  };
  if (trigger) visit(trigger.id);
  let t = 400;
  setTimeout(() => { setStatus(run.id, "running"); run.startedAt = now(); emit(run.id, "log", { level: "info", message: `Test run of draft v${wf.version} started.` }); }, t);
  for (const id of order) {
    const node = nodes.find((n) => n.id === id)!;
    t += 350;
    setTimeout(() => emit(run.id, "node_started", { nodeId: node.id, nodeName: node.name, nodeType: node.type }), t);
    if (node.type === "human.approval") {
      t += 700; setTimeout(() => emit(run.id, "approval_requested", { nodeId: node.id, reason: "Test mode: approvals are auto-approved." }), t);
      t += 900; setTimeout(() => emit(run.id, "approval_resolved", { nodeId: node.id, decision: "approved", by: "Test mode" }), t);
    }
    if (node.type === "ai.agent" || node.type === "ai.division") { t += 900; setTimeout(() => emit(run.id, "llm_call", llm(18_000, 1_500, "Working on the step…")), t); }
    t += node.type.startsWith("ai.") ? 1400 : 650;
    setTimeout(() => emit(run.id, "node_finished", { nodeId: node.id, nodeName: node.name, status: "success", durationMs: node.type.startsWith("ai.") ? 2300 : 120 + Math.round(Math.random() * 400), output: F.sampleOutput(node.type) }), t);
  }
  t += 400;
  setTimeout(() => { run.activeSeconds = Math.round(t / 1000); setStatus(run.id, "succeeded"); }, t);
}

// ---------------------------------------------------------------- billing
function billingSummary(from?: string, to?: string): BillingSummary {
  const days = 30;
  const daily = Array.from({ length: days }, (_, i) => {
    const d = new Date(F.NOW - (days - 1 - i) * 864e5);
    const weekday = d.getDay() !== 0 && d.getDay() !== 6;
    const base = (weekday ? 6200 : 2100) + Math.round(Math.sin(i * 1.7) * 1400 + i * 120);
    return { date: d.toISOString().slice(0, 10), chargeKes: base, tokenCostKes: Math.round(base * 0.31), humanEquivalentKes: Math.round(base * 3.4) };
  });
  const lineFor = (id: string, name: string, chargeKes: number, hours: number, runs: number): SpendLine => ({ id, name, chargeKes, costKes: Math.round(chargeKes * 0.31), hours, runs, humanEquivalentKes: Math.round(hours * 3 * 2200) });
  const byHire = db.hires.filter((h) => !h.divisionId).map((h) => lineFor(h.id, h.displayName, h.spentKes, h.activeSeconds / 3600, 4 + (h.activeSeconds % 23))).sort((a, b) => b.chargeKes - a.chargeKes);
  const byDivision = db.divisions.map((d) => ({
    ...lineFor(d.id, d.name, d.spentKes, d.activeSeconds / 3600, 6),
    members: d.structure.roles.map((r) => db.hires.find((h) => h.id === r.hireId)).filter((h): h is Hire => !!h).map((h) => ({ hireId: h.id, displayName: h.displayName, hourlyRateKes: h.template.hourlyRateKes, chargeKes: h.spentKes, activeMinutes: Math.round(h.activeSeconds / 60) })),
  }));
  const byWorkflow = db.workflows.filter((w) => w.runsThisMonth).map((w) => lineFor(w.id, w.name, Math.round(w.runsThisMonth * 41.5), w.runsThisMonth * 0.03, w.runsThisMonth));
  const all = [...byHire, ...byDivision, ...byWorkflow];
  const chargeKes = Math.round(all.reduce((s, l) => s + l.chargeKes, 0));
  const activeHours = all.reduce((s, l) => s + l.hours, 0);
  return {
    from: from ?? daily[0]!.date, to: to ?? daily[days - 1]!.date, currency: "KES",
    totals: { chargeKes, tokenCostKes: Math.round(chargeKes * 0.31), tokenCostUsd: Math.round((chargeKes * 0.31) / 129), activeHours, humanEquivalentKes: Math.round(activeHours * 3 * 2200), humanEquivalentHours: Math.round(activeHours * 3), hoursSaved: Math.round(activeHours * 2), inputTokens: 38_400_000, outputTokens: 3_120_000, runs: 1_612, marginKes: Math.round(chargeKes * 0.69), savingsKes: Math.round(activeHours * 3 * 2200) - chargeKes },
    assumptions: { humanHourlyRateKes: 2200, humanEffortMultiplier: 3, usdKesRate: 129 },
    byHire, byDivision, byWorkflow, daily,
  };
}

// ---------------------------------------------------------------- router
type Body = Record<string, unknown> | undefined;
type Handler = (m: RegExpMatchArray, q: URLSearchParams, body: Body) => unknown;
const routes: Array<[string, RegExp, Handler]> = [];
const on = (method: string, pattern: string, h: Handler) => routes.push([method, new RegExp("^" + pattern.replace(/:(\w+)/g, "([^/]+)") + "$"), h]);

// auth & orgs
on("POST", "/v1/auth/login", (_m, _q, b) => {
  const email = String(b?.email ?? "").toLowerCase();
  if (!email || String(b?.password ?? "").length < 8) throw new MockHttpError(401, "invalid_credentials", "That email and password don't match an account.");
  ls()?.setItem(LS_AUTH, "1");
  return me();
});
on("POST", "/v1/auth/logout", () => { ls()?.removeItem(LS_AUTH); return { ok: true }; });
on("GET", "/v1/auth/me", () => me());
on("POST", "/v1/auth/switch-org", (_m, _q, b) => { const id = String(b?.orgId); if (!F.MEMBERSHIPS.some((x) => x.orgId === id)) notFound("Organisation"); ls()?.setItem(LS_ORG, id); return me(); });
on("GET", "/v1/orgs", () => list(db.orgs));
on("GET", "/v1/orgs/current", () => db.orgs.find((o) => o.id === session().orgId));
on("PATCH", "/v1/orgs/current", (_m, _q, b) => { const s = need("org.manage"); const o = db.orgs.find((x) => x.id === s.orgId)!; const { settings, ...rest } = (b ?? {}) as { settings?: Record<string, unknown> }; Object.assign(o, rest); if (settings) o.settings = { ...o.settings, ...settings }; audit("org.update", "org", b ?? {}); return o; });
on("GET", "/v1/members", () => list(db.members));
on("POST", "/v1/invitations", (_m, _q, b) => {
  need("members.manage");
  const expiresAt = new Date(Date.now() + 7 * 864e5).toISOString();
  const m: Member = { userId: `invitation:${uid("900")}`, email: String(b?.email), name: String(b?.email), role: (b?.role as Role) ?? "member", status: "invited", joinedAt: expiresAt, lastActiveAt: null, expiresAt };
  db.members.push(m); audit("invitations.create", "invitation", { email: m.email, role: m.role });
  const token = `mock_${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  return { invitation: { id: m.userId.slice(11), email: m.email, role: m.role, expiresAt }, token, acceptPath: `/accept-invitation?token=${token}` };
});
on("PATCH", "/v1/members/:id", (m, _q, b) => { need("members.manage"); const x = db.members.find((y) => y.userId === m[1]) ?? notFound("Member"); if (x.role === "owner") throw new MockHttpError(409, "owner_locked", "The owner's role can't be changed here. Transfer ownership first."); x.role = b?.role as Role; audit("member.update", "member", { email: x.email, role: x.role }); return x; });
on("DELETE", "/v1/members/:id", (m) => { need("members.manage"); db.members = db.members.filter((y) => y.userId !== m[1]); return { ok: true }; });

// catalog & hires
on("GET", "/v1/catalog/agents", (_m, q) => {
  const term = (q.get("q") ?? "").toLowerCase(); const cat = q.get("category");
  return list(db.templates.filter((t) => t.published !== false && (!cat || t.category === cat) && (!term || [t.name, t.title, t.summary, ...t.skills].join(" ").toLowerCase().includes(term))));
});
on("GET", "/v1/catalog/agents/:id", (m) => db.templates.find((t) => t.id === m[1]) ?? notFound("Agent"));
/** Harnesses an agent can run on, and the models this org calls strong (a recommendation only). Mirrors services/api GET /v1/harnesses. */
const DEFAULT_STRONG = ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6-sol"];
on("GET", "/v1/harnesses", () => {
  const configured = (db.orgs.find((o) => o.id === session().orgId)?.settings as { harness?: { strongModels?: string[] } } | undefined)?.harness?.strongModels;
  return { items: [{ id: "opencode", label: "OpenCode", default: true, enabled: true }, { id: "handsfree", label: "Handsfree", default: false, enabled: true }], strongModels: configured ?? DEFAULT_STRONG, strongModelsConfigured: Array.isArray(configured) };
});
on("GET", "/v1/hires", () => list(db.hires));
on("POST", "/v1/hires", (_m, _q, b) => {
  need("hires.create");
  const t = db.templates.find((x) => x.id === b?.templateId) ?? notFound("Agent template");
  if (b?.autoApprove && !can(session().role, "org.manage")) throw new MockHttpError(403, "forbidden", "Only admins can turn on auto-approve.");
  if (b?.harness && t.harness === "native") throw new MockHttpError(400, "bad_request", "This agent runs on the Kazini loop and cannot be switched to another harness");
  if (b?.harness && b.harness !== "opencode" && b.harness !== "handsfree") throw new MockHttpError(400, "validation_error", "Unknown harness");
  const harness = (b?.harness as "opencode" | "handsfree" | undefined) ?? t.harness;
  const h: Hire = { id: uid("200"), orgId: session().orgId, templateId: t.id, harness, harnessOverride: (b?.harness as "opencode" | "handsfree" | undefined) ?? null, template: { id: t.id, name: t.title, title: t.title, avatar: t.avatar, category: t.category, hourlyRateKes: t.hourlyRateKes, evalScore: t.evalScore, harness, model: t.model }, hiredBy: F.ME_USER.id,
    displayName: String(b?.displayName || t.name), status: "active", budgetCapKes: Number(b?.budgetCapKes), spentKes: 0, activeSeconds: 0, ...budgetHoursOf({ budgetCapKes: Number(b?.budgetCapKes), spentKes: 0, activeSeconds: 0 }, t.hourlyRateKes), toolGrants: (b?.toolGrants as Hire["toolGrants"]) ?? [], autoApprove: Boolean(b?.autoApprove), rating: null, notes: null, divisionId: null, activity: "idle", currentTaskTitle: null, createdAt: now(), updatedAt: now() };
  db.hires.unshift(h);
  let gw: { gatewayKey: Record<string, unknown>; endpoints: unknown } | null = null;
  if (t.features?.includes("gateway")) {
    const created = mockCreateKey(h.id, "First key");
    gw = { gatewayKey: { key: created.key, shownOnce: true, ...created.gatewayKey }, endpoints: gatewayEndpoints() };
  }
  audit("hire.create", "hire", { template: t.name, budgetCapKes: h.budgetCapKes });
  pushActivity({ type: "hire_created", actor: { kind: "user", id: F.ME_USER.id, name: F.ME_USER.name }, summary: `Hired ${h.displayName} as ${t.title}`, ref: { kind: "hire", id: h.id, name: h.displayName } });
  return gw ? { ...h, ...gw } : h;
});
on("GET", "/v1/hires/:id", (m): HireDetail => {
  const h = hireById(m[1]!);
  const tasks = db.tasks.filter((t) => t.hireId === h.id);
  const runs = db.runs.filter((r) => r.refId === h.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { ...h, stats: { tasksCompleted: tasks.filter((t) => t.status === "done").length + Math.round(h.activeSeconds / 9000), tasksOpen: tasks.filter((t) => !["done", "failed", "cancelled"].includes(t.status)).length, hoursThisMonth: Math.round((h.activeSeconds / 3600) * 0.7 * 10) / 10, spentThisMonthKes: Math.round(h.spentKes * 0.7), avgRunMinutes: 38 }, recentRuns: runs.slice(0, 10) };
});
on("PATCH", "/v1/hires/:id", (m, _q, b) => {
  need("hires.manage");
  const h = hireById(m[1]!);
  if (b && "autoApprove" in b && !can(session().role, "org.manage")) throw new MockHttpError(403, "forbidden", "Only admins can change auto-approve.");
  const { harness, ...rest } = (b ?? {}) as { harness?: "opencode" | "handsfree" | null };
  if (harness !== undefined) {
    const tplHarness = db.templates.find((x) => x.id === h.templateId)?.harness ?? "native";
    if (harness && tplHarness === "native") throw new MockHttpError(400, "bad_request", "This agent runs on the Kazini loop and cannot be switched to another harness");
    if (harness && harness !== "opencode" && harness !== "handsfree") throw new MockHttpError(400, "validation_error", "Unknown harness");
    h.harnessOverride = harness; h.harness = harness ?? tplHarness; h.template.harness = h.harness;
  }
  Object.assign(h, rest, { updatedAt: now() });
  audit("hire.update", "hire", { displayName: h.displayName, ...b });
  return h;
});
on("POST", "/v1/hires/:id/release", (m) => { need("hires.manage"); const h = hireById(m[1]!); h.status = "released"; h.activity = "idle"; audit("hire.release", "hire", { displayName: h.displayName }); return h; });
on("POST", "/v1/hires/:id/tasks", (m, _q, b) => {
  need("hires.assign");
  const h = hireById(m[1]!);
  if (h.status !== "active") throw new MockHttpError(409, "hire_not_active", `${h.displayName} is ${h.status}. Resume the hire to assign work.`);
  const task: Task = { id: uid("400"), divisionId: null, hireId: h.id, parentTaskId: null, title: String(b?.title), description: String(b?.description ?? ""), status: "todo", result: null, createdByUserId: F.ME_USER.id, createdByHireId: null, createdAt: now(), updatedAt: now() };
  db.tasks.unshift(task);
  const run: Run = { id: uid("500"), kind: "agent", refId: h.id, refName: h.displayName, taskId: task.id, taskTitle: task.title, parentRunId: null, status: "queued", input: (b?.input as Record<string, unknown>) ?? {}, output: null, error: null, startedAt: null, finishedAt: null, activeSeconds: 0, costUsd: 0, chargeKes: 0, inputTokens: 0, outputTokens: 0, createdAt: now() };
  db.runs.unshift(run); db.events.set(run.id, []);
  simulateAgentRun(run, h, task);
  const input = (b?.input ?? {}) as Record<string, any>;
  if (input.mode === "learner") setTimeout(() => { mentorReply(h, input); run.status = "succeeded"; task.status = "done"; }, 900);
  return { task, run };
});

// ---------------------------------------------------------------- IDE gateway keys, artifacts, learner mode
const gatewayEndpoints = () => { const base = typeof window === "undefined" ? "https://kazini.example" : window.location.origin; return { anthropic: `${base}/gateway/anthropic`, openai: `${base}/gateway/openai/v1`, base }; };
function randomKey() { const a = new Uint8Array(32); crypto.getRandomValues(a); return "kzk_" + btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function mockCreateKey(hireId: string, label: string) {
  const key = randomKey();
  const gatewayKey: GatewayKey = { id: uid("910"), hireId, label, prefix: key.slice(0, 12), status: "active", active: true, expiresAt: null, ipAllowlist: [], rateLimitPerMin: 60, lastUsedAt: null, requestCount: 0, inputTokens: 0, outputTokens: 0, createdAt: now(), createdByName: F.ME_USER.name, rotatedFrom: null };
  db.gatewayKeys.unshift(gatewayKey);
  return { key, gatewayKey };
}
const gwHire = (id: string) => { const h = hireById(id); const t = db.templates.find((x) => x.id === h.templateId); if (!t?.features?.includes("gateway")) throw new MockHttpError(400, "bad_request", "This agent does not have an IDE gateway."); return h; };
const connAdmin = () => { const r = need("connections.own").role; return r === "owner" || r === "admin"; };
on("GET", "/v1/connections", () => { const admin = connAdmin(); return { items: db.connections.filter((c) => admin || c.scope === "org" || c.mine).map((c) => ({ ...c, removable: admin || c.mine })), nextCursor: null }; });
on("POST", "/v1/connections", (_m, _q, b) => {
  need("connections.own");
  if (b?.shared && !connAdmin()) throw new MockHttpError(403, "forbidden", "Only an admin can share a connection with the whole organisation");
  const c: Connection = { id: uid("930"), name: String(b?.name), connector: String(b?.connector), type: b?.type as Connection["type"], maskedHint: "••••••••", scope: b?.shared ? "org" : "user", ownerName: F.ME_USER.name, mine: true, removable: true, createdAt: now() };
  db.connections.unshift(c); audit("connections.connect", "connection", { connector: c.connector, scope: c.scope });
  return { connection: c };
});
on("DELETE", "/v1/connections/:id", (m) => {
  need("connections.own"); const i = db.connections.findIndex((c) => c.id === m[1]); if (i < 0) notFound("Connection");
  if (!connAdmin() && !db.connections[i]!.mine) throw new MockHttpError(403, "forbidden", "Only the person who connected this, or an admin, can disconnect it");
  audit("connections.disconnect", "connection", { connector: db.connections[i]!.connector }); db.connections.splice(i, 1); return { ok: true };
});
// agent import (admin): draft -> test -> configure -> publish
const importHost = (c: Record<string, unknown>) => { for (const k of ["cardUrl", "url", "baseUrl", "tokenEndpoint"]) { const v = c[k]; if (typeof v === "string") { try { return new URL(v).host; } catch { /* next */ } } } return typeof c.agentRuntimeArn === "string" ? "bedrock-agentcore" : typeof c.resource === "string" ? "vertex-ai" : null; };
const importOf = (id: string) => db.imports.find((x) => x.id === id) ?? notFound("Imported agent");
const syncImportTemplate = (a: ImportedAgent) => {
  const i = db.templates.findIndex((t) => t.id === a.id);
  const t = { id: a.id, orgId: session().orgId, name: a.name, title: a.title, avatar: null, summary: a.summary, skills: a.skills, systemPrompt: "Imported agent", defaultTools: [], hourlyRateKes: a.hourlyRateKes, model: "imported", category: a.category, features: ["imported"], requiredConnections: [], evalScore: null, evalReport: null, version: 1, published: a.published, scope: "tenant", createdAt: a.createdAt, kind: "imported", risk: a.risk, dataAccess: a.dataAccess, imported: a.source ? { type: a.source.type, host: a.source.host, tested: !!a.source.test?.ok } : null } as unknown as AgentTemplate;
  if (i >= 0) db.templates[i] = t; else db.templates.unshift(t);
};
function mockImport(b: Record<string, any>, cfg: Record<string, any> = {}): ImportedAgent {
  const { type, ...config } = (b.source ?? {}) as Record<string, any>;
  if (!["a2a", "mcp", "openai", "webhook", "agentcore", "copilot-studio", "vertex", "agentspace"].includes(type)) throw new MockHttpError(400, "bad_request", "Unknown source type");
  for (const k of ["cardUrl", "url", "baseUrl"]) if (config[k] !== undefined && !/^https?:\/\/[^/@\s]+/.test(String(config[k]))) throw new MockHttpError(400, "bad_request", `${k} must be an http(s) address`);
  const a: ImportedAgent = { id: uid("a10"), name: String(cfg.name ?? b.name ?? `Imported ${type} agent`), title: String(cfg.title ?? "Imported agent"), summary: String(cfg.summary ?? ""), skills: cfg.skills ?? [], hourlyRateKes: Number(cfg.hourlyRateKes ?? 0), category: cfg.category ?? "operations", risk: cfg.risk ?? "high", dataAccess: cfg.dataAccess ?? [], published: false, kind: "imported", evalScore: null, createdAt: new Date().toISOString(), hires: 0, source: { type, config, test: null, host: importHost(config) }, credential: b.credential && Object.keys(b.credential).length ? { id: uid("93a"), name: `${cfg.name ?? type} (import)`, hint: "••••••••" } : null };
  db.imports.unshift(a); syncImportTemplate(a); audit("imports.create", "agent_template", { type });
  return a;
}
/** Just enough YAML for a manifest: `key: value`, `[a, b]` lists and one level of nested blocks. */
function miniYaml(text: string): Record<string, any> {
  const scalar = (v: string): any => { const t = v.trim(); if (/^\[.*\]$/.test(t)) return t.slice(1, -1).split(",").map((x) => x.trim()).filter(Boolean); if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t); if (t === "true" || t === "false") return t === "true"; return t.replace(/^["']|["']$/g, ""); };
  const out: Record<string, any> = {}; let block: Record<string, any> | null = null;
  for (const raw of text.split("\n")) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const m = raw.match(/^(\s*)([\w-]+):\s*(.*)$/); if (!m) throw new Error("bad line");
    if (m[1]!.length === 0) { if (m[3] === "") { block = {}; out[m[2]!] = block; } else { block = null; out[m[2]!] = scalar(m[3]!); } }
    else if (block) block[m[2]!] = scalar(m[3]!); else throw new Error("bad indent");
  }
  return out;
}
on("GET", "/v1/imports", () => { need("catalog.manage"); return list(db.imports); });
on("POST", "/v1/imports", (_m, _q, b) => { need("catalog.manage"); return { import: mockImport(b ?? {}) }; });
on("POST", "/v1/imports/manifest", (_m, _q, b) => {
  need("catalog.manage"); let doc: Record<string, any>;
  const text = String(b?.manifest ?? "").trim();
  try { doc = text.startsWith("{") ? JSON.parse(text) : miniYaml(text); } catch { throw new MockHttpError(400, "bad_request", "Manifest is not valid JSON or YAML"); }
  if (!doc.source || typeof doc.source !== "object") throw new MockHttpError(400, "bad_request", "Manifest needs a source block, e.g. source: {type: webhook, url: https://…}");
  return { import: mockImport({ source: doc.source, credential: b?.credential }, doc) };
});
on("POST", "/v1/imports/:id/test", (m) => {
  need("catalog.manage"); const a = importOf(m[1]!); const cfg = a.source!.config;
  const target = String(cfg.cardUrl ?? cfg.url ?? cfg.baseUrl ?? cfg.agentRuntimeArn ?? cfg.resource ?? "");
  const bad = /fail|invalid|unreachable/i.test(target);
  const tools = a.source!.type === "mcp" ? [{ name: "ask", description: "Ask a question", inputSchema: { properties: { question: { type: "string" } }, required: ["question"] } }, { name: "search", description: "Search the docs", inputSchema: { properties: { query: { type: "string" } }, required: ["query"] } }] : undefined;
  a.source!.test = bad ? { at: new Date().toISOString(), ok: false, error: "Could not reach that address (connection refused)" }
    : { at: new Date().toISOString(), ok: true, described: { protocol: a.source!.type, name: importHost(cfg) ?? "Imported agent", description: "Reachable and answered the test call.", skills: a.source!.type === "mcp" ? ["ask", "search"] : ["invoices", "reconciliation"], details: tools ? { tools } : {} } };
  audit("imports.test", "agent_template", { ok: !bad }); syncImportTemplate(a);
  return { test: a.source!.test };
});
on("PATCH", "/v1/imports/:id", (m, _q, b) => {
  need("catalog.manage"); const a = importOf(m[1]!);
  for (const k of ["name", "title", "summary", "skills", "hourlyRateKes", "risk", "dataAccess", "category"] as const) if (b?.[k] !== undefined) (a as any)[k] = b[k];
  if (b?.source) { const { type, ...config } = (b.source as Record<string, any>); a.source = { type, config, test: null, host: importHost(config) }; a.published = false; }
  syncImportTemplate(a); audit("imports.update", "agent_template", {}); return { import: a };
});
on("POST", "/v1/imports/:id/publish", (m) => {
  need("catalog.manage"); const a = importOf(m[1]!);
  if (!a.source?.test?.ok) throw new MockHttpError(409, "conflict", "Test the connection successfully before publishing");
  if (a.source.type === "mcp" && !a.source.config.toolName) throw new MockHttpError(400, "bad_request", "Choose which MCP tool this agent calls before publishing");
  a.published = true; syncImportTemplate(a); audit("imports.publish", "agent_template", {}); return { import: a };
});
on("POST", "/v1/imports/:id/unpublish", (m) => { need("catalog.manage"); const a = importOf(m[1]!); a.published = false; syncImportTemplate(a); return { import: a }; });
on("DELETE", "/v1/imports/:id", (m) => {
  need("catalog.manage"); const a = importOf(m[1]!);
  if (db.hires.some((h) => h.templateId === a.id)) throw new MockHttpError(409, "conflict", "This agent has been hired; unpublish it instead of deleting");
  db.imports = db.imports.filter((x) => x.id !== a.id); db.templates = db.templates.filter((t) => t.id !== a.id); return { ok: true };
});
on("GET", "/v1/hires/:id/setup", (m) => {
  const h = hireById(m[1]!); const t = db.templates.find((x) => x.id === h.templateId);
  const items = (t?.requiredConnections ?? []).map((requirement) => {
    const alternatives = requirement.split("|"); const hit = db.connections.find((c) => alternatives.includes(c.connector) && (c.scope === "org" || c.mine));
    return { requirement, alternatives, satisfied: !!hit, via: hit ? (hit.scope === "org" ? "org" : "own") : null, connector: hit?.connector ?? null };
  });
  return { needsSetup: items.some((i) => !i.satisfied), items };
});
// ---------------------------------------------------------------- Desktop Link (docs/DESKTOP-LINK.md)
const devOf = (id: string) => db.devices.find((d) => d.id === id) ?? notFound("Device");
on("GET", "/v1/devices", () => { need("hires.request"); return { devices: db.devices, serverPublicKey: "mock" }; });
on("GET", "/v1/devices/admin", () => { need("catalog.manage"); return { policy: db.desktopPolicy, devices: db.devices.map((d) => ({ ...d, ownerEmail: "owner@kazini.local", ownerName: "Demo Owner" })) }; });
on("GET", "/v1/devices/policy", () => { need("catalog.manage"); return { policy: db.desktopPolicy }; });
on("PUT", "/v1/devices/policy", (_m, _q, b) => { need("catalog.manage"); db.desktopPolicy = { ...db.desktopPolicy, ...(b as object) } as typeof db.desktopPolicy; audit("devices.policy.update", "org", {}); return { policy: db.desktopPolicy }; });
on("POST", "/v1/devices/pairings", (_m, _q, b) => {
  need("hires.request"); hireById(String(b?.hireId));
  const code = Array.from({ length: 10 }, () => "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[Math.floor(Math.random() * 32)]).join(""); const c = `${code.slice(0, 5)}-${code.slice(5)}`;
  audit("devices.pairing.create", "device_pairing", {});
  return { pairingId: uid("d50"), code: c, expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), link: `${typeof window === "undefined" ? "https://kazini.example" : window.location.origin}/pair?code=${c}`, deepLink: `kazini://pair?code=${c}&server=https%3A%2F%2Fapi.kazini.example`, server: "https://api.kazini.example" };
});
on("GET", "/v1/devices/pairings/:id", (m) => ({ id: m[1], status: "pending", expiresAt: new Date(Date.now() + 600_000).toISOString(), deviceId: null }));
on("POST", "/v1/devices/pair", (_m, _q, b) => {
  const d = { id: uid("d00"), hireId: F.H(25).id, ownerId: F.ids.user(1), name: String(b?.name || "My computer"), os: String(b?.os ?? ""), appVersion: String(b?.version ?? ""), tier: (b?.tier === 0 ? 0 : 1) as 0 | 1, status: "active" as const, online: b?.tier === 0, filesSync: false, machineControl: false, screenControl: false, permsExpiresAt: null, permsActive: true, killed: false, grantVersion: 1, lastSeenAt: now(), createdAt: now(), revokedAt: null, capabilities: null };
  db.devices.unshift(d); db.deviceGrants[d.id] = []; return { deviceId: d.id, deviceToken: "mock-token", serverPublicKey: "mock", wsUrl: "ws://localhost/device/ws", apiBase: "http://localhost" };
});
on("GET", "/v1/devices/prompts", () => { need("hires.request"); return { prompts: db.devicePrompts }; });
on("POST", "/v1/devices/prompts/:id/decide", (m, _q, b) => { need("hires.request"); const p = db.devicePrompts.find((x) => x.id === m[1]) ?? notFound("Prompt"); db.devicePrompts = db.devicePrompts.filter((x) => x !== p); audit("devices.prompt.decide", "device_prompt", { decision: b?.decision }); return { id: p.id, status: b?.decision, scope: b?.scope }; });
on("GET", "/v1/devices/proposals", (_m, q) => { need("hires.request"); const st = q.get("status"); return { proposals: db.deviceProposals.filter((p) => !st || p.status === st) }; });
on("GET", "/v1/devices/proposals/:id", (m) => { need("hires.request"); return db.deviceProposals.find((p) => p.id === m[1]) ?? notFound("Proposal"); });
on("POST", "/v1/devices/proposals/:id/decide", (m, _q, b) => {
  need("hires.request"); const p = db.deviceProposals.find((x) => x.id === m[1]) ?? notFound("Proposal"); const d = devOf(p.deviceId);
  p.status = b?.decision === "approved" ? (d.online ? "applied" : "approved") : "rejected"; p.decidedAt = now(); if (p.status === "applied") p.appliedAt = now();
  audit("devices.proposal.decide", "write_back_proposal", { decision: b?.decision }); return { id: p.id, status: p.status, queued: p.status === "approved" };
});
on("GET", "/v1/devices/notifications", () => { need("hires.request"); return { unread: db.deviceNotes.filter((n) => !n.read).length, notifications: db.deviceNotes }; });
const ALERT_EVENTS: Array<[string, string, boolean[]]> = [
  ["prompt", "The agent asks permission on your computer", [true, true, true]], ["proposal", "A change to your files needs your approval", [true, true, true]],
  ["run_finished", "A desktop task finishes", [true, true, true]], ["run_failed", "A desktop task fails", [true, true, true]], ["run_needs_input", "A desktop task needs your input", [true, true, true]],
  ["reconnect", "Your computer reconnects with news", [true, false, false]], ["device", "A computer is connected, paused or disconnected", [true, false, false]],
];
const alertPrefs = ALERT_EVENTS.map(([event, label, [inApp, email, push]]) => ({ event, label, inApp, email, push, custom: false }));
on("GET", "/v1/notifications/prefs", () => ({ prefs: alertPrefs, emailAvailable: true, pushAvailable: false, vapidPublicKey: null, pushSubscriptions: 0 }));
on("PUT", "/v1/notifications/prefs", (_m, _q, b) => { for (const x of (b as { prefs: typeof alertPrefs }).prefs) { const p = alertPrefs.find((y) => y.event === x.event); if (p) Object.assign(p, { inApp: x.inApp, email: x.email, push: x.push, custom: true }); } return { ok: true }; });
on("POST", "/v1/notifications/test", () => ({ ok: true }));
on("POST", "/v1/notifications/push/subscribe", () => ({ ok: true }));
on("POST", "/v1/notifications/push/unsubscribe", () => ({ ok: true }));
on("POST", "/v1/devices/notifications/read", () => { db.deviceNotes.forEach((n) => (n.read = true)); return { ok: true }; });
on("GET", "/v1/devices/:id", (m) => {
  need("hires.request"); const d = devOf(m[1]!);
  return { device: d, policy: db.desktopPolicy, grants: db.deviceGrants[d.id] ?? [],
    sessions: [{ id: uid("d60"), connectedAt: F.ago(d.online ? 42 : 60 * 20), disconnectedAt: d.online ? null : F.ago(60 * 20 - 3), ip: "197.232.0.14", appVersion: d.appVersion }],
    activity: [{ id: uid("d70"), kind: "upload", status: "done", path: db.deviceFiles[d.id]?.[0]?.path ?? "", bytes: 388, at: F.ago(60 * 5) }, { id: uid("d70"), kind: "writeback", status: "done", path: "/Users/wanjiru/Documents/Contracts/index.md", bytes: 220, at: F.ago(60 * 25) }],
    files: db.deviceFiles[d.id] ?? [] };
});
on("PATCH", "/v1/devices/:id", (m, _q, b) => {
  need("hires.request"); const d = devOf(m[1]!); const x = (b ?? {}) as Record<string, unknown>;
  for (const k of ["name", "filesSync", "machineControl", "screenControl", "permsExpiresAt"]) if (k in x) (d as unknown as Record<string, unknown>)[k] = x[k];
  if (!d.machineControl) d.screenControl = false; d.grantVersion++; audit("devices.update", "device", x); return { device: d };
});
on("PUT", "/v1/devices/:id/grants", (m, _q, b) => { need("hires.request"); const d = devOf(m[1]!); db.deviceGrants[d.id] = ((b?.grants ?? []) as Array<Record<string, unknown>>).map((g) => ({ id: uid("d10"), path: String(g.path), read: g.read !== false, write: !!g.write, delete: !!g.delete, expiresAt: (g.expiresAt as string) ?? null })); d.grantVersion++; audit("devices.grants.set", "device", {}); return { grants: db.deviceGrants[d.id] }; });
on("POST", "/v1/devices/:id/revoke", (m) => { need("hires.request"); const d = devOf(m[1]!); d.status = "revoked"; d.online = false; d.filesSync = d.machineControl = d.screenControl = false; d.revokedAt = now(); db.deviceFiles[d.id] = []; audit("devices.revoke", "device", {}); return { ok: true }; });
on("POST", "/v1/devices/:id/kill", (m, _q, b) => { need("hires.request"); const d = devOf(m[1]!); d.killed = !!b?.killed; audit("devices.kill", "device", { killed: d.killed }); return { device: d }; });
on("GET", "/v1/gateway/keys", () => { need("hires.create"); return { keys: db.gatewayKeys.map((k) => ({ ...k, hireName: hireById(k.hireId).displayName })) }; });
on("GET", "/v1/hires/:id/gateway-keys", (m) => { need("hires.request"); gwHire(m[1]!); return { keys: db.gatewayKeys.filter((k) => k.hireId === m[1]), usage: F.GATEWAY_USAGE, endpoints: gatewayEndpoints() }; });
on("POST", "/v1/hires/:id/gateway-keys", (m, _q, b) => { need("hires.request"); gwHire(m[1]!); const c = mockCreateKey(m[1]!, String(b?.label ?? "")); audit("gateway.key.create", "gateway_key", { prefix: c.gatewayKey.prefix }); return { key: c.key, shownOnce: true, gatewayKey: c.gatewayKey, endpoints: gatewayEndpoints() }; });
on("POST", "/v1/hires/:id/gateway-keys/:keyId/rotate", (m, _q, b) => {
  need("hires.request"); gwHire(m[1]!);
  const old = db.gatewayKeys.find((k) => k.id === m[2] && k.hireId === m[1] && k.status === "active") ?? notFound("Active key");
  const c = mockCreateKey(m[1]!, old.label); c.gatewayKey.rotatedFrom = old.id;
  const grace = Number(b?.graceMinutes ?? 60);
  if (grace === 0) { old.status = "revoked"; old.active = false; } else old.expiresAt = new Date(Date.now() + grace * 60_000).toISOString();
  audit("gateway.key.rotate", "gateway_key", { prefix: old.prefix, graceMinutes: grace });
  return { key: c.key, shownOnce: true, gatewayKey: c.gatewayKey, endpoints: gatewayEndpoints() };
});
on("POST", "/v1/hires/:id/gateway-keys/:keyId/revoke", (m) => { need("hires.request"); const k = db.gatewayKeys.find((x) => x.id === m[2] && x.hireId === m[1]) ?? notFound("Key"); k.status = "revoked"; k.active = false; audit("gateway.key.revoke", "gateway_key", { prefix: k.prefix }); return { gatewayKey: k }; });
on("PATCH", "/v1/hires/:id/gateway-keys/:keyId", (m, _q, b) => { need("hires.request"); const k = db.gatewayKeys.find((x) => x.id === m[2] && x.hireId === m[1]) ?? notFound("Key"); Object.assign(k, b); return { gatewayKey: k }; });
on("GET", "/v1/hires/:id/artifacts", (m, q) => { const kind = q.get("kind"); return { items: db.artifacts.filter((a) => a.hireId === m[1] && (!kind || a.kind === kind)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) }; });
on("GET", "/v1/runs/:id/artifacts", (m) => ({ items: db.artifacts.filter((a) => a.runId === m[1]) }));
on("GET", "/v1/artifacts/:id", (m) => ({ artifact: db.artifacts.find((a) => a.id === m[1]) ?? notFound("Artifact") }));

/** The offline Teacher: answers a learner event with the next turn and saves it like the real agent does. */
function mentorReply(h: Hire, input: Record<string, any>): Artifact[] {
  const save = (kind: Artifact["kind"], name: string, content: unknown, version = 1): Artifact => { const a: Artifact = { id: uid("900"), runId: uid("501"), hireId: h.id, kind, name, version, createdAt: now(), content: JSON.stringify(content) }; db.artifacts.unshift(a); return a; };
  const base = { module: "JOINs", confidence: "high" as const, uncertainty: null, sources: [{ title: "PostgreSQL documentation: Joined tables", url: "https://www.postgresql.org/docs/current/queries-table-expressions.html" }] };
  if (input.event === "answer") {
    const qs = (input.quiz?.questions ?? []) as Array<{ id: string; prompt: string; answerIndex: number; explanation?: string }>;
    const given = (input.answers ?? []) as Array<{ questionId: string; choiceIndex: number }>;
    const wrong = qs.filter((q) => given.find((g) => g.questionId === q.id)?.choiceIndex !== q.answerIndex);
    const turn: LessonTurn = { ...base, type: "feedback", title: wrong.length ? "Let's fix one thing" : "Well done", body: wrong.length ? "You are close. One idea needs another look." : "All correct. On to the next idea.",
      feedback: { correct: qs.length - wrong.length, total: qs.length, misconceptions: wrong.map((q) => `Missed: ${q.prompt}`.slice(0, 140)), reteach: wrong.map((q) => q.explanation ?? "").filter(Boolean).join(" ") },
      nextReview: wrong.map((q, i) => ({ topic: q.prompt.slice(0, 50), dueAt: new Date(Date.now() + (1 + i * 2) * 86400_000).toISOString().slice(0, 10) })) };
    return [save("lesson", `feedback: ${turn.title}`, turn)];
  }
  const turn: LessonTurn = { ...base, type: "lesson", module: "Window functions", title: "RANK() numbers rows inside a group", body: "A **window function** computes a value for each row using a set of related rows, without collapsing them like GROUP BY.", example: "```sql\nSELECT id, category,\n  RANK() OVER (PARTITION BY category ORDER BY opened_at) AS nth\nFROM tickets;\n```", confidence: "medium", uncertainty: "Syntax for tie handling differs a little between databases; check yours.", questions: [{ id: "w1", prompt: "What does PARTITION BY do in a window function?", choices: ["Splits rows into groups for the calculation", "Deletes duplicate rows", "Sorts the final output"], answerIndex: 0, explanation: "PARTITION BY defines the groups the window function works within." }] };
  return [save("lesson", `lesson: ${turn.title}`, turn)];
}

// divisions
on("GET", "/v1/catalog/divisions", () => list(db.divisionTemplates));
on("GET", "/v1/divisions", () => list(db.divisions.map(divisionSummary)));
on("POST", "/v1/divisions", (_m, _q, b) => {
  need("divisions.create");
  const tpl = db.divisionTemplates.find((t) => t.id === b?.templateId);
  const structure = (b?.structure as Division["structure"]) ?? tpl?.structure ?? notFound("Division template");
  const roles = structure.roles.map((r) => {
    const t = db.templates.find((x) => x.id === r.templateId)!;
    const h: Hire = { id: uid("200"), orgId: session().orgId, templateId: t.id, template: { id: t.id, name: t.title, title: t.title, avatar: t.avatar, category: t.category, hourlyRateKes: t.hourlyRateKes, evalScore: t.evalScore }, hiredBy: F.ME_USER.id, displayName: r.title, status: "active", budgetCapKes: Math.round(Number(b?.budgetCapKes) / structure.roles.length), spentKes: 0, activeSeconds: 0, ...budgetHoursOf({ budgetCapKes: Math.round(Number(b?.budgetCapKes) / structure.roles.length), spentKes: 0, activeSeconds: 0 }, t.hourlyRateKes), toolGrants: t.defaultTools, autoApprove: false, rating: null, notes: null, divisionId: null, activity: "idle", currentTaskTitle: null, createdAt: now(), updatedAt: now() };
    db.hires.push(h);
    return { ...r, hireId: h.id };
  });
  const d = { budgetUsedPct: 0, id: uid("300"), orgId: session().orgId, templateId: tpl?.id ?? null, name: String(b?.name), goal: String(b?.goal), status: "active" as const, budgetCapKes: Number(b?.budgetCapKes), spentKes: 0, structure: { roles }, leadHireId: roles.find((r) => r.reportsTo === null)?.hireId ?? null, createdAt: now(), updatedAt: now(), activeSeconds: 0 };
  roles.forEach((r) => { const h = db.hires.find((x) => x.id === r.hireId)!; h.divisionId = d.id; });
  db.divisions.unshift(d);
  audit("division.create", "division", { name: d.name, budgetCapKes: d.budgetCapKes });
  pushActivity({ type: "division_started", actor: { kind: "user", id: F.ME_USER.id, name: F.ME_USER.name }, summary: `Started ${d.name} with ${roles.length} agents`, ref: { kind: "division", id: d.id, name: d.name } });
  return divisionSummary(d);
});
on("POST", "/v1/divisions/custom", (_m, _q, b) => {
  need("divisions.create");
  type M = { hireId?: string; templateId?: string; displayName?: string; hours?: number; responsibilities?: string };
  const members = [b?.lead as M, ...((b?.specialists as M[]) ?? [])];
  if (!b?.name || !b?.goal || !members[0] || members.length < 2) throw new MockHttpError(400, "validation_error", "A division needs a name, a goal, a lead and at least one specialist.");
  let budget = 0;
  const roles = members.map((m, i) => {
    let h = m.hireId ? db.hires.find((x) => x.id === m.hireId) : undefined;
    if (m.hireId && !h) notFound("Hire");
    if (h?.divisionId) throw new MockHttpError(409, "conflict", `${h.displayName} already belongs to a division.`);
    if (!h) {
      need("hires.create");
      const t = db.templates.find((x) => x.id === m.templateId) ?? notFound("Agent template");
      const cap = Math.round((m.hours ?? 20) * t.hourlyRateKes * 1.15);
      h = { id: uid("200"), orgId: session().orgId, templateId: t.id, template: { id: t.id, name: t.title, title: t.title, avatar: t.avatar, category: t.category, hourlyRateKes: t.hourlyRateKes, evalScore: t.evalScore }, hiredBy: F.ME_USER.id, displayName: m.displayName?.trim() || t.title, status: "active", budgetCapKes: cap, spentKes: 0, activeSeconds: 0, ...budgetHoursOf({ budgetCapKes: cap, spentKes: 0, activeSeconds: 0 }, t.hourlyRateKes), toolGrants: t.defaultTools, autoApprove: false, rating: null, notes: null, divisionId: null, activity: "idle", currentTaskTitle: null, createdAt: now(), updatedAt: now() };
      db.hires.push(h);
    }
    budget += h.budgetCapKes;
    return { key: i === 0 ? "lead" : `specialist-${i}`, title: h.displayName, templateId: h.templateId, reportsTo: i === 0 ? null : "lead", responsibilities: m.responsibilities ?? "", hireId: h.id };
  });
  const d = { budgetUsedPct: 0, id: uid("300"), orgId: session().orgId, templateId: null, name: String(b.name), goal: String(b.goal), status: "active" as const, budgetCapKes: budget, spentKes: 0, structure: { roles }, leadHireId: roles[0]!.hireId, createdAt: now(), updatedAt: now(), activeSeconds: 0 };
  roles.forEach((r) => { db.hires.find((x) => x.id === r.hireId)!.divisionId = d.id; });
  db.divisions.unshift(d);
  audit("division.create", "division", { name: d.name, custom: true });
  return divisionSummary(d);
});
on("GET", "/v1/divisions/:id", (m): DivisionDetail => {
  const d = db.divisions.find((x) => x.id === m[1]) ?? notFound("Division");
  const runs = db.runs.filter((r) => r.refId === d.id || (r.parentRunId && db.runs.find((p) => p.id === r.parentRunId)?.refId === d.id));
  const main = runs.find((r) => r.kind === "division");
  const activity = main ? eventsFor(main).slice(-40) : [];
  const root = db.tasks.find((t) => t.divisionId === d.id && !t.parentTaskId);
  return {
    ...divisionSummary(d), activeSeconds: d.activeSeconds,
    members: d.structure.roles.map((r) => ({ roleKey: r.key, title: r.title, reportsTo: r.reportsTo, responsibilities: r.responsibilities, hire: hireById(r.hireId!) })),
    tasks: db.tasks.filter((t) => t.divisionId === d.id), runs, activity,
    report: (root?.result?.markdown as string | undefined) ?? null,
  };
});
on("POST", "/v1/divisions/:id/run", (m, _q, b) => {
  need("divisions.run");
  const d = db.divisions.find((x) => x.id === m[1]) ?? notFound("Division");
  if (b?.goal) d.goal = String(b.goal);
  d.status = "active";
  const run: Run = { id: uid("500"), kind: "division", refId: d.id, refName: d.name, taskId: null, taskTitle: d.name, parentRunId: null, status: "running", input: { goal: d.goal }, output: null, error: null, startedAt: now(), finishedAt: null, activeSeconds: 0, costUsd: 0, chargeKes: 0, inputTokens: 0, outputTokens: 0, createdAt: now() };
  db.runs.unshift(run); db.events.set(run.id, []);
  setTimeout(() => emit(run.id, "log", { level: "info", message: `Division run started with ${d.structure.roles.length} members.` }), 500);
  return { runId: run.id };
});
on("PATCH", "/v1/divisions/:id", (m, _q, b) => { need("divisions.create"); const d = db.divisions.find((x) => x.id === m[1]) ?? notFound("Division"); Object.assign(d, b, { updatedAt: now() }); return divisionSummary(d); });
on("POST", "/v1/divisions/:id/disband", (m) => { need("divisions.create"); const d = db.divisions.find((x) => x.id === m[1]) ?? notFound("Division"); d.status = "disbanded" as never; return divisionSummary(d); });

// tasks & runs
on("GET", "/v1/tasks", (_m, q) => list(db.tasks.filter((t) => (!q.get("divisionId") || t.divisionId === q.get("divisionId")) && (!q.get("hireId") || t.hireId === q.get("hireId")) && (!q.get("status") || t.status === q.get("status")))));
on("GET", "/v1/runs", (_m, q) => list(db.runs.filter((r) => (!q.get("kind") || r.kind === q.get("kind")) && (!q.get("status") || r.status === q.get("status")) && (!q.get("refId") || r.refId === q.get("refId"))).sort((a, b) => b.createdAt.localeCompare(a.createdAt))));
on("GET", "/v1/runs/:id", (m): RunDetail => {
  const r = db.runs.find((x) => x.id === m[1]) ?? notFound("Run");
  const div = r.kind === "division" ? db.divisions.find((d) => d.id === r.refId) : undefined;
  // Division runs: each member's own minutes at its own rate (the mock splits the run's time by role weight).
  const members = div ? div.structure.roles.map((x) => db.hires.find((h) => h.id === x.hireId)).filter((h): h is Hire => !!h) : [];
  const usage = members.length ? (() => {
    const total = Math.max(r.activeSeconds, 60 * members.length);
    const byAgent = members.map((h, i) => {
      const secs = Math.round((total * (members.length - i)) / ((members.length * (members.length + 1)) / 2));
      return { hireId: h.id, displayName: h.displayName, role: h.template.title, activeMinutes: Math.round((secs / 60) * 100) / 100, calls: 2 + i, hourlyRateKes: h.template.hourlyRateKes, chargeKes: Math.round(((secs / 3600) * h.template.hourlyRateKes * 1.15) * 100) / 100 };
    });
    return { byAgent, totalActiveMinutes: Math.round(byAgent.reduce((s, a) => s + a.activeMinutes, 0) * 100) / 100, totalChargeKes: Math.round(byAgent.reduce((s, a) => s + (a.chargeKes ?? 0), 0) * 100) / 100 };
  })() : undefined;
  const money = can(session().role, "benefits.view");
  const shown = usage && !money ? { ...usage, totalChargeKes: undefined, byAgent: usage.byAgent.map((a) => ({ ...a, hourlyRateKes: undefined, chargeKes: undefined })) } : usage;
  const hh = r.kind === "agent" ? db.hires.find((h) => h.id === r.refId)?.harness ?? db.hires.find((h) => h.id === r.refId)?.template.harness : undefined;
  return { ...r, harness: hh === "opencode" || hh === "handsfree" ? hh : "native", events: eventsFor(r), usage: shown };
});
on("POST", "/v1/runs/:id/cancel", (m) => { const r = db.runs.find((x) => x.id === m[1]) ?? notFound("Run"); emit(r.id, "log", { level: "warn", message: `Run cancelled by ${F.ME_USER.name}.` }); setStatus(r.id, "cancelled"); audit("run.cancel", "run", { run: r.refName }); return r; });

// approvals
on("GET", "/v1/approvals", (_m, q) => list(db.approvals.filter((a) => !q.get("status") || a.status === q.get("status")).sort((a, b) => b.createdAt.localeCompare(a.createdAt))));
on("POST", "/v1/approvals/:id/decide", (m, _q, b) => {
  need("approvals.decide");
  const a = db.approvals.find((x) => x.id === m[1]) ?? notFound("Approval");
  if (a.status !== "pending") throw new MockHttpError(409, "already_decided", `This request was already ${a.status}.`);
  a.status = b?.decision === "approve" ? "approved" : "rejected"; a.comment = (b?.comment as string) || null; a.decidedBy = F.ME_USER.id; a.decidedByName = F.ME_USER.name; a.decidedAt = now();
  emit(a.runId, "approval_resolved", { approvalId: a.id, decision: a.status, by: F.ME_USER.name, comment: a.comment });
  const run = db.runs.find((r) => r.id === a.runId);
  if (run?.status === "waiting_approval") setStatus(run.id, a.status === "approved" ? "running" : "failed");
  audit("approval.decide", "approval", { decision: a.status, connector: a.action.connector });
  return a;
});

// workflows
on("GET", "/v1/workflows", () => list(db.workflows));
on("POST", "/v1/workflows", (_m, _q, b) => {
  need("workflows.edit");
  const w: Workflow = { id: uid("700"), name: String(b?.name ?? "Untitled workflow"), description: String(b?.description ?? ""), status: "draft", graph: (b?.graph as Workflow["graph"]) ?? { nodes: [{ id: "n1", type: "trigger.manual", name: "Run manually", position: { x: 0, y: 120 }, config: {} }], edges: [] }, trigger: { type: "manual" }, version: 1, publishedVersion: null, createdBy: F.ME_USER.id, createdByName: F.ME_USER.name, createdAt: now(), updatedAt: now(), lastRun: null, runsThisMonth: 0 };
  db.workflows.unshift(w);
  return w;
});
on("GET", "/v1/workflows/:id", (m) => db.workflows.find((w) => w.id === m[1]) ?? notFound("Workflow"));
on("PATCH", "/v1/workflows/:id", (m, _q, b) => {
  need("workflows.edit");
  const w = db.workflows.find((x) => x.id === m[1]) ?? notFound("Workflow");
  if (b?.graph) { w.version = w.publishedVersion && w.version === w.publishedVersion ? w.version + 1 : w.version; const trig = (b.graph as Workflow["graph"]).nodes.find((n) => n.type.startsWith("trigger.")); w.trigger = trig?.type === "trigger.email" ? { type: "email", webhookUrl: w.trigger?.webhookUrl ?? `/api/v1/hooks/em_${w.id.slice(-12)}/email` } : trig?.type === "trigger.webhook" ? { type: "webhook", webhookUrl: w.trigger?.webhookUrl ?? `/api/v1/hooks/wh_${w.id.slice(-12)}` } : trig?.type === "trigger.schedule" ? { type: "schedule", cron: String(trig.config.cron ?? "0 7 * * 1") } : { type: "manual" }; }
  Object.assign(w, b, { updatedAt: now() });
  return w;
});
on("DELETE", "/v1/workflows/:id", (m) => { need("workflows.edit"); db.workflows = db.workflows.filter((w) => w.id !== m[1]); return { ok: true }; });
on("POST", "/v1/workflows/:id/publish", (m) => {
  need("workflows.publish");
  const w = db.workflows.find((x) => x.id === m[1]) ?? notFound("Workflow");
  w.publishedVersion = w.version; w.status = "active"; w.updatedAt = now();
  audit("workflow.publish", "workflow", { name: w.name, version: w.version });
  pushActivity({ type: "workflow_published", actor: { kind: "user", id: F.ME_USER.id, name: F.ME_USER.name }, summary: `Published ${w.name} v${w.version}`, ref: { kind: "workflow", id: w.id, name: w.name } });
  return w;
});
on("POST", "/v1/workflows/:id/run", (m) => {
  need("workflows.run");
  const w = db.workflows.find((x) => x.id === m[1]) ?? notFound("Workflow");
  const run: Run = { id: uid("500"), kind: "workflow", refId: w.id, refName: w.name, taskId: null, taskTitle: null, parentRunId: null, status: "queued", input: {}, output: null, error: null, startedAt: null, finishedAt: null, activeSeconds: 0, costUsd: 0, chargeKes: 0, inputTokens: 0, outputTokens: 0, createdAt: now() };
  db.runs.unshift(run); db.events.set(run.id, []);
  w.lastRun = { id: run.id, status: "running", at: now() };
  simulateWorkflowRun(run, w);
  return { runId: run.id };
});
on("GET", "/v1/workflows/:id/runs", (m) => list(db.runs.filter((r) => r.refId === m[1])));

// connectors & credentials
on("GET", "/v1/connectors", () => list([...CONNECTORS, ...db.customConnectors].sort((a, b) => a.key.localeCompare(b.key))));
on("GET", "/v1/connectors/:key", (m) => [...CONNECTORS, ...db.customConnectors].find((c) => c.key === m[1]) ?? notFound("Connector"));
on("GET", "/v1/credentials", () => list(db.credentials));
on("POST", "/v1/credentials", (_m, _q, b) => {
  need("credentials.manage");
  const data = (b?.data ?? {}) as Record<string, string>;
  const secret = Object.values(data).join("");
  const c: Credential = { id: uid("800"), name: String(b?.name), connector: String(b?.connector), type: b?.type as Credential["type"], maskedHint: secret.length > 4 ? `••••••••${secret.slice(-4)}` : "••••", createdAt: now(), createdByName: F.ME_USER.name, lastUsedAt: null };
  db.credentials.unshift(c);
  audit("credential.create", "credential", { connector: c.connector, name: c.name });
  return c;
});
on("DELETE", "/v1/credentials/:id", (m) => { need("credentials.manage"); db.credentials = db.credentials.filter((c) => c.id !== m[1]); audit("credential.delete", "credential", {}); return { ok: true }; });
on("POST", "/v1/connectors/generate", (_m, _q, b) => {
  need("connectors.generate");
  const name = String(b?.name ?? "Custom API");
  const key = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "custom-api";
  const c: (typeof CONNECTORS)[number] = { key, name, category: "Custom", icon: "🧩", description: `Generated from ${b?.openapiUrl ? String(b.openapiUrl) : "an uploaded OpenAPI spec"}.`, iconType: "emoji" as const, builtin: false,
    generator: { warnings: ["2 operations without operationId were named from their path.", "DELETE /customers/{id} skipped: destructive operations need manual review."], truncated: false, totalOperations: 4, actionCount: 3, llmPolished: true },
    auth: { type: "api_key", fields: [{ key: "apiKey", label: "API key", secret: true }] },
    actions: [
      { key: "list_customers", name: "List customers", description: "GET /customers", risk: "low" as const, inputSchema: { type: "object", properties: { page: { type: "integer" } } } },
      { key: "get_customer", name: "Get customer", description: "GET /customers/{id}", risk: "low" as const, inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
      { key: "create_payment", name: "Create payment", description: "POST /payments", risk: "high" as const, inputSchema: { type: "object", properties: { amount: { type: "number" }, phone: { type: "string" } }, required: ["amount", "phone"] } },
    ] };
  db.customConnectors.push(c);
  audit("connector.generate", "connector", { key });
  return c;
});

// billing, audit, dashboard
on("GET", "/v1/billing/summary", (_m, q) => { need("billing.view"); return billingSummary(q.get("from") ?? undefined, q.get("to") ?? undefined); });
on("GET", "/v1/billing/invoices", () => { need("billing.view"); return list(db.invoices); });
on("GET", "/v1/audit", (_m, q) => { need("audit.view"); const actor = q.get("actor")?.toLowerCase(); return list(db.audit.filter((a) => !actor || a.actorName.toLowerCase().includes(actor) || a.action.includes(actor))); });
on("GET", "/v1/dashboard", (): Dashboard => {
  const b = billingSummary();
  const active = db.hires.filter((h) => h.status === "active");
  const s = session();
  const mine = db.runs.filter((r) => r.kind === "agent").slice(0, 8);
  const byStatus = <K extends string>(xs: Array<{ status: K }>) => xs.reduce<Partial<Record<K, number>>>((acc, x) => ({ ...acc, [x.status]: (acc[x.status] ?? 0) + 1 }), {});
  const workWith = db.hires.filter((h) => h.status !== "released" && mine.some((r) => r.refId === h.id || h.divisionId));
  return {
    view: can(s.role, "benefits.view") ? "benefits" : "usage",
    usage: {
      myRuns30d: mine.length, myRunsInProgress: mine.filter((r) => ["queued", "running", "waiting_approval"].includes(r.status)).length,
      myAgentHours30d: Math.round(mine.reduce((x, r) => x + r.activeSeconds, 0) / 36) / 100,
      myRunsByStatus: byStatus(mine), myTasksByStatus: byStatus(db.tasks.filter((t) => !t.parentTaskId).slice(0, 12)),
      myPendingRequests: db.hireRequests.filter((r) => r.status === "pending" && r.requestedBy?.id === F.ME_USER.id).length,
      myRecentRuns: mine,
      hires: workWith.slice(0, 8).map((h) => ({ id: h.id, displayName: h.displayName, status: h.status, templateId: h.templateId, divisionId: h.divisionId, activeHours: Math.round(h.activeSeconds / 36) / 100, budgetHours: h.budgetHours, budgetHoursUsed: h.budgetHoursUsed, budgetHoursRemaining: h.budgetHoursRemaining, budgetUsedPct: h.budgetUsedPct })),
    },
    activeHires: active.length, divisionsWorking: db.divisions.filter((d) => d.status === "active").length,
    hoursThisMonth: Math.round(b.totals.activeHours * 10) / 10, hoursLastMonth: 96.2, spendKesThisMonth: b.totals.chargeKes, humanEquivalentKes: b.totals.humanEquivalentKes, hoursSaved: b.totals.hoursSaved,
    pendingApprovals: db.approvals.filter((a) => a.status === "pending").length, runsToday: db.runs.filter((r) => Date.now() - Date.parse(r.createdAt) < 864e5).length,
    spendSeries: b.daily.map((d) => ({ date: d.date, chargeKes: d.chargeKes, humanEquivalentKes: d.humanEquivalentKes })),
    activity: db.activity.slice(0, 14),
    topHires: [...db.hires].sort((x, y) => y.activeSeconds - x.activeSeconds).slice(0, 5).map((h) => ({ hireId: h.id, displayName: h.displayName, templateId: h.templateId, title: h.template.name, hours: Math.round((h.activeSeconds / 3600) * 10) / 10, chargeKes: h.spentKes })),
  };
});

// memory (§14.5)
const canSeeNamespace = (m: MemoryRecord) => m.scope !== "user" || m.scopeId === F.ME_USER.id || can(session().role, "org.manage");
on("GET", "/v1/memory", (_m, q) => {
  session();
  const term = (q.get("q") ?? "").toLowerCase().trim();
  const status = q.get("status") ?? "active";
  let items = db.memories.filter((m) => canSeeNamespace(m)
    && (!q.get("namespace") || m.namespace === q.get("namespace"))
    && (!q.get("scope") || m.scope === q.get("scope"))
    && (!q.get("scopeId") || m.scopeId === q.get("scopeId"))
    && (!q.get("strategy") || m.strategy === q.get("strategy"))
    && (!q.get("trust") || m.trust === q.get("trust"))
    && (status === "all" ? m.status !== "deleted" || can(session().role, "org.manage") : m.status === status));
  if (term) {
    const words = term.split(/\s+/);
    items = items.map((m) => ({ m, s: words.filter((w) => (m.content + " " + m.scopeName).toLowerCase().includes(w)).length }))
      .filter((x) => x.s > 0).sort((a, b) => b.s - a.s).map((x) => x.m);
  } else items = [...items].sort((a, b) => (b.lastAccessedAt ?? "").localeCompare(a.lastAccessedAt ?? ""));
  return { items, nextCursor: null, total: items.length };
});
on("GET", "/v1/memory/health", () => { session(); return computeHealth(db.memories); });
on("GET", "/v1/memory/policy", () => { session(); return db.memoryPolicy; });
on("PATCH", "/v1/memory/policy", (_m, _q, b) => { need("org.manage"); Object.assign(db.memoryPolicy, b); audit("memory.policy.update", "org", b ?? {}); return db.memoryPolicy; });
on("POST", "/v1/memory/forget-user", (_m, _q, b) => {
  need("org.manage");
  const userId = String(b?.userId);
  let deleted = 0;
  for (const m of db.memories) if (m.status !== "deleted" && m.scope === "user" && m.scopeId === userId) { m.status = "deleted"; deleted++; }
  audit("memory.forget_user", "user", { userId, deleted });
  return { deleted };
});
on("GET", "/v1/memory/:id", (m) => db.memories.find((x) => x.id === m[1]) ?? notFound("Memory"));
on("PATCH", "/v1/memory/:id", (m, _q, b) => {
  need("hires.manage");
  const r = db.memories.find((x) => x.id === m[1]) ?? notFound("Memory");
  if (typeof b?.content === "string" && /ignore (all )?previous|you must now/i.test(b.content)) throw new MockHttpError(422, "memory_rejected", "Memories can't contain instructions to agents.");
  Object.assign(r, b, { updatedAt: now() });
  if (b?.content) { r.trust = "verified"; r.source = { ...r.source, kind: "human" }; }
  audit("memory.update", "memory", { id: r.id });
  return r;
});
on("DELETE", "/v1/memory/:id", (m) => { need("hires.manage"); const r = db.memories.find((x) => x.id === m[1]) ?? notFound("Memory"); r.status = "deleted"; audit("memory.delete", "memory", { id: r.id }); return { ok: true }; });
on("DELETE", "/v1/memory", (_m, q) => {
  need("org.manage");
  const ns = q.get("namespace");
  if (!ns) throw new MockHttpError(400, "namespace_required", "Choose a namespace to forget.");
  let deleted = 0;
  for (const r of db.memories) if (r.namespace === ns && r.status !== "deleted") { r.status = "deleted"; deleted++; }
  audit("memory.forget_namespace", "memory", { namespace: ns, deleted });
  return { deleted };
});

// agent trail (§15.3): derived from run events so the trail and timelines agree
type TrailRow = { id: string; seq: number; runId: string | null; hireId: string | null; kind: string; actor: "agent" | "human" | "system"; summary: string; data: Record<string, unknown>; createdAt: string; hasSensitive: boolean; divisionId: string | null; workflowId: string | null };
function buildTrail(): TrailRow[] {
  const rows: Omit<TrailRow, "seq" | "id">[] = [];
  const high = new Set(CONNECTORS.flatMap((c) => c.actions.filter((a) => a.risk === "high").map((a) => `${c.key}.${a.key}`)));
  for (const run of [...db.runs].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const hire = run.kind === "agent" ? db.hires.find((h) => h.id === run.refId) : null;
    const base = { runId: run.id, hireId: hire?.id ?? null, divisionId: run.kind === "division" ? run.refId : hire?.divisionId ?? null, workflowId: run.kind === "workflow" ? run.refId : null };
    const evs = eventsFor(run);
    rows.push({ ...base, kind: "run.started", actor: "system", summary: `Started: ${run.taskTitle ?? run.refName}`, data: { kind: run.kind, input: Object.keys(run.input ?? {}) }, createdAt: run.startedAt ?? run.createdAt, hasSensitive: false });
    if (evs.length && run.kind !== "workflow") rows.push({ ...base, kind: "context.built", actor: "system", summary: `Context built for ${run.refName}: ${hire?.toolGrants.length ?? 0} tools, model claude-sonnet-5-5`, data: { model: "claude-sonnet-5-5", tools: hire?.toolGrants.map((g) => `${g.connector}.${g.action}`) ?? [], promptHash: "sha256:9f2c…a41e" }, createdAt: evs[0]!.at, hasSensitive: true });
    for (const e of evs) {
      const d = e.data as Record<string, unknown>;
      const at = e.at;
      if (e.type === "llm_call") {
        rows.push({ ...base, kind: "llm.response", actor: "agent", summary: `Model replied (${Number(d.outputTokens ?? 0).toLocaleString("en-KE")} tokens)`, data: { model: d.model, inputTokens: d.inputTokens, outputTokens: d.outputTokens, latencyMs: d.latencyMs }, createdAt: at, hasSensitive: true });
        rows.push({ ...base, kind: "decision", actor: "agent", summary: "Decided the next step", data: { decision: "tool_call", rationale: String(d.preview ?? ""), tools: [] }, createdAt: at, hasSensitive: false });
      } else if (e.type === "tool_call") {
        const tool = String(d.tool ?? `${d.connector}.${d.action}`);
        rows.push({ ...base, kind: "tool.call", actor: "agent", summary: `Called ${tool}`, data: { connector: d.connector ?? tool.split(".")[0], action: d.action ?? tool.split(".")[1], risk: high.has(tool) ? "high" : "low" }, createdAt: at, hasSensitive: true });
      } else if (e.type === "tool_result") {
        rows.push({ ...base, kind: "tool.result", actor: "system", summary: d.ok === false ? "Tool failed" : "Tool returned", data: { ok: d.ok !== false, durationMs: d.durationMs }, createdAt: at, hasSensitive: true });
      } else if (e.type === "delegation") {
        rows.push({ ...base, kind: "delegation.created", actor: "agent", summary: `${d.fromName} delegated "${d.title}" to ${d.toName}`, data: { roleKey: d.roleKey, toHireId: d.toHireId }, createdAt: at, hasSensitive: false });
      } else if (e.type === "approval_requested") {
        rows.push({ ...base, kind: "approval.requested", actor: "agent", summary: `Asked for approval: ${d.reason ?? "high-risk action"}`, data: { connector: d.connector, action: d.action }, createdAt: at, hasSensitive: true });
      } else if (e.type === "approval_resolved") {
        rows.push({ ...base, kind: "approval.decided", actor: "human", summary: `${d.by ?? "A reviewer"} ${d.decision === "rejected" ? "rejected" : "approved"} the request`, data: { decision: d.decision, comment: d.comment ?? null }, createdAt: at, hasSensitive: false });
        if (d.decision === "rejected") rows.push({ ...base, kind: "policy.denied", actor: "system", summary: "Action blocked: the approval was rejected", data: { reason: "approval_rejected" }, createdAt: at, hasSensitive: false });
      } else if (e.type === "memory_retrieved") {
        rows.push({ ...base, kind: "memory.read", actor: "system", summary: `Recalled ${Array.isArray(d.results) ? d.results.length : 0} memories`, data: { ids: Array.isArray(d.results) ? (d.results as Array<{ id: string }>).map((r) => r.id) : [] }, createdAt: at, hasSensitive: false });
      } else if (e.type === "memory_written") {
        rows.push({ ...base, kind: "memory.write", actor: "system", summary: `Saved ${d.written ?? 0} new, merged ${d.merged ?? 0}`, data: { written: d.written, merged: d.merged, rejected: d.rejected }, createdAt: at, hasSensitive: false });
      } else if (e.type === "memory_compacted") {
        rows.push({ ...base, kind: "memory.compacted", actor: "system", summary: "Compacted the context window", data: { beforeTokens: d.beforeTokens, afterTokens: d.afterTokens }, createdAt: at, hasSensitive: false });
      } else if (e.type === "node_finished") {
        rows.push({ ...base, kind: "workflow.node", actor: "system", summary: `Step "${d.nodeName}" ${d.status === "error" ? "failed" : "finished"}`, data: { nodeId: d.nodeId, status: d.status, durationMs: d.durationMs }, createdAt: at, hasSensitive: true });
      }
    }
    if (hire && hire.template.category === "risk" && evs.length) rows.push({ ...base, kind: "policy.denied", actor: "system", summary: "Refused jira.delete_issue: not granted to this agent", data: { reason: "tool_not_granted", connector: "jira", action: "delete_issue" }, createdAt: evs[Math.min(3, evs.length - 1)]!.at, hasSensitive: false });
    if (["succeeded", "failed", "cancelled", "budget_exhausted"].includes(run.status)) rows.push({ ...base, kind: "run.finished", actor: "system", summary: `Run ${run.status.replace("_", " ")}`, data: { status: run.status, totals: { llmCalls: evs.filter((x) => x.type === "llm_call").length, toolCalls: evs.filter((x) => x.type === "tool_call").length, inputTokens: run.inputTokens, outputTokens: run.outputTokens, costUsd: run.costUsd, activeSeconds: run.activeSeconds } }, createdAt: run.finishedAt ?? run.createdAt, hasSensitive: false });
  }
  return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((r, i) => ({ ...r, seq: i + 1, id: `00000000-0000-4000-8f00-${String(i + 1).padStart(12, "0")}` }));
}
const trailOut = ({ divisionId: _d, workflowId: _w, ...r }: TrailRow) => r;
on("GET", "/v1/trail", (_m, q) => {
  session();
  const term = q.get("q")?.toLowerCase();
  let rows = buildTrail().filter((r) => (!q.get("runId") || r.runId === q.get("runId")) && (!q.get("hireId") || r.hireId === q.get("hireId"))
    && (!q.get("divisionId") || r.divisionId === q.get("divisionId")) && (!q.get("workflowId") || r.workflowId === q.get("workflowId"))
    && (!q.get("kind") || q.get("kind")!.split(",").includes(r.kind)) && (!q.get("actor") || r.actor === q.get("actor"))
    && (!q.get("from") || r.createdAt >= q.get("from")!) && (!q.get("to") || r.createdAt < q.get("to")!) && (!term || r.summary.toLowerCase().includes(term)));
  rows = rows.reverse();
  const limit = Number(q.get("limit") ?? 50);
  const start = q.get("cursor") ? Number(q.get("cursor")) : 0;
  const page = rows.slice(start, start + limit);
  return { items: page.map(trailOut), nextCursor: start + limit < rows.length ? String(start + limit) : null };
});
on("GET", "/v1/trail/verify", () => { need("audit.view"); return { ok: true, checked: buildTrail().length, firstBrokenSeq: null }; });
on("GET", "/v1/trail/:id", (m, q) => {
  const row = buildTrail().find((r) => r.id === m[1]) ?? notFound("Trail entry");
  if (q.get("reveal") !== "1") return trailOut(row);
  need("audit.view");
  if (!q.get("reason") || String(q.get("reason")).length < 3) throw new MockHttpError(400, "reason_required", "Give a reason for revealing sealed content.");
  audit("trail.reveal", "trail_entry", { seq: row.seq, reason: q.get("reason") });
  return { entry: trailOut(row), revealed: row.hasSensitive, sensitive: row.hasSensitive ? { note: "Mock sealed content", kind: row.kind, messages: [{ role: "system", content: "You are a Kazini agent…" }, { role: "user", content: row.summary }] } : null };
});

// billing additions, invitations (api-shaped)
on("POST", "/v1/billing/invoices/generate", (_m, _q, b) => {
  need("org.manage");
  const month = String(b?.month ?? "");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new MockHttpError(400, "bad_request", "month must be YYYY-MM");
  const start = new Date(`${month}-01T00:00:00Z`);
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  const lines = db.hires.filter((h) => h.spentKes > 0).slice(0, 8).map((h) => ({ description: `${h.displayName} (${h.template.name})`, quantity: Math.round(h.activeSeconds / 36) / 100, unit: "agent-hours", unitKes: h.template.hourlyRateKes, amountKes: h.spentKes }));
  const inv = { id: uid("950"), number: `INV-${month}`, periodStart: start.toISOString(), periodEnd: end.toISOString(), totalKes: lines.reduce((x, l) => x + l.amountKes, 0), status: "draft" as const, lines, issuedAt: null, label: start.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }) };
  db.invoices = [inv, ...db.invoices.filter((i) => i.periodStart !== inv.periodStart)];
  audit("billing.invoices.generate", "invoice", { month });
  return { invoice: inv };
});
// sign-in providers (§16)
const PROVIDERS: AuthProvider[] = [
  { id: "entra", type: "entra", label: "Microsoft Entra ID", kind: "redirect", startUrl: "/api/v1/auth/sso/entra/start" },
  { id: "okta", type: "oidc", label: "Okta", kind: "redirect", startUrl: "/api/v1/auth/sso/okta/start" },
  { id: "adfs", type: "saml", label: "Corporate AD (ADFS)", kind: "redirect", startUrl: "/api/v1/auth/sso/adfs/start" },
  { id: "ad", type: "ldap", label: "Active Directory", kind: "password" },
];
const DOMAINS: Record<string, string> = { "mtobank.co.ke": "entra", "savanna.energy": "okta", "corp.kazini.local": "ad", "adfs.kazini.local": "adfs" };
on("GET", "/v1/auth/providers", () => ({ providers: PROVIDERS, password: { enabled: true } }));
on("POST", "/v1/auth/discover", (_m, _q, b) => {
  const email = String(b?.email ?? "").toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new MockHttpError(400, "validation_error", "Invalid body");
  const domain = email.split("@")[1]!;
  const p = PROVIDERS.find((x) => x.id === DOMAINS[domain]) ?? null;
  return { domain, provider: p, password: domain !== "mtobank.co.ke", ssoOnly: domain === "mtobank.co.ke" };
});
on("POST", "/v1/auth/ldap/:id/login", (_m, _q, b) => {
  if (String(b?.password ?? "").length < 8) throw new MockHttpError(401, "invalid_credentials", "Invalid username or password");
  ls()?.setItem(LS_AUTH, "1");
  return me();
});
on("GET", "/v1/auth/sso/config", () => {
  need("org.manage");
  const mk = (p: AuthProvider, extra: Record<string, unknown>, details: Record<string, unknown>) => ({
    ...p, domains: Object.entries(DOMAINS).filter(([, v]) => v === p.id).map(([d]) => d), org: "kazini-demo", appliesToThisOrg: true, jit: true,
    defaultRole: "member", syncRoles: true, roleMapping: {}, testUrl: p.kind === "redirect" ? `${p.startUrl}?next=%2Fsettings%3Ftab%3Dsso` : `/login?provider=${p.id}`, details, ...extra,
  });
  return {
    callbackBase: "https://kazini.example.com/api", localLoginEnabled: true, ssoOnly: false, orgDomains: Object.keys(DOMAINS),
    providers: [
      mk(PROVIDERS[0]!, { roleMapping: { "Kazini.Admin": "admin", "Kazini.Manager": "manager", "4f1c2a9e-0b6d-4c8e-9a51-8d2f0c7b6e13": "viewer" } }, { tenantId: "8f3c1d2e-4b5a-4c6d-9e8f-0a1b2c3d4e5f", authority: "https://login.microsoftonline.com", clientId: "6a1f…e9d2", redirectUri: "https://kazini.example.com/api/v1/auth/sso/entra/callback", allowedTenants: ["8f3c1d2e-4b5a-4c6d-9e8f-0a1b2c3d4e5f"], groupsClaim: ["groups", "roles"], clientSecret: "set" }),
      mk(PROVIDERS[1]!, { roleMapping: { "kazini-admins": "admin" }, org: "savanna-energy", appliesToThisOrg: false }, { issuer: "https://savanna.okta.com", clientId: "0oa9…x7", redirectUri: "https://kazini.example.com/api/v1/auth/sso/okta/callback", scopes: "openid email profile groups", groupsClaim: "groups", clientSecret: "set" }),
      mk(PROVIDERS[2]!, { roleMapping: { "Kazini Managers": "manager" } }, { entryPoint: "https://adfs.kazini.local/adfs/ls/", idpIssuer: "http://adfs.kazini.local/adfs/services/trust", spEntityId: "https://kazini.example.com/api/v1/auth/saml/adfs/metadata", acsUrl: "https://kazini.example.com/api/v1/auth/saml/adfs/acs", metadataUrl: "https://kazini.example.com/api/v1/auth/saml/adfs/metadata", signedAssertions: "required", idpCertificates: 1, signsRequests: false }),
      mk(PROVIDERS[3]!, { roleMapping: { "CN=Kazini Admins,OU=Groups,DC=corp,DC=kazini,DC=local": "admin" } }, { url: "ldaps://dc1.corp.kazini.local:636", baseDn: "DC=corp,DC=kazini,DC=local", bindDn: "CN=svc-kazini,OU=Service,DC=corp,DC=kazini,DC=local", lookup: "sAMAccountName or userPrincipalName", groups: "memberOf", tls: "LDAPS" }),
    ],
  };
});

// hire requests (§17)
const isAdminRole = () => can(session().role, "hires.create");
on("GET", "/v1/hire-requests", (_m, q) => {
  session();
  const status = q.get("status");
  const items = db.hireRequests.filter((r) => (!status || r.status === status) && (isAdminRole() && !q.get("mine") ? true : r.requestedBy?.id === F.ME_USER.id));
  return { items: [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), nextCursor: null };
});
on("POST", "/v1/hire-requests", (_m, _q, b) => {
  need("hires.request");
  const t = b?.templateId ? db.templates.find((x) => x.id === b.templateId) ?? notFound("Agent template") : null;
  const dt = b?.divisionTemplateId ? db.divisionTemplates.find((x) => x.id === b.divisionTemplateId) ?? notFound("Division template") : null;
  if (String(b?.reason ?? "").trim().length < 10) throw new MockHttpError(400, "validation_error", "Tell an admin what the agent will do (10+ characters)");
  const r: HireRequest = {
    id: uid("e00"), kind: t ? "agent" : "division", templateId: t?.id ?? null, divisionTemplateId: dt?.id ?? null,
    template: t ? { id: t.id, name: t.name, title: t.title, category: t.category } : null, divisionTemplate: dt ? { id: dt.id, name: dt.name, roles: dt.structure.roles.length } : null,
    reason: String(b?.reason), hoursPerMonth: Number(b?.hoursPerMonth), neededBy: (b?.neededBy as string) ?? null, status: "pending",
    requestedBy: { id: F.ME_USER.id, name: F.ME_USER.name, email: F.ME_USER.email }, decidedBy: null, decidedAt: null, decisionNote: null, hireId: null, divisionId: null, createdAt: now(),
  };
  db.hireRequests.unshift(r); audit("hire_requests.create", "hire_request", { hoursPerMonth: r.hoursPerMonth });
  return { request: r };
});
on("POST", "/v1/hire-requests/:id/approve", (m, _q, b) => {
  need("hires.create");
  const r = db.hireRequests.find((x) => x.id === m[1]) ?? notFound("Hire request");
  if (r.status !== "pending") throw new MockHttpError(409, "request_closed", `Request is already ${r.status}`);
  let hire: Hire | null = null;
  if (r.templateId) {
    const t = db.templates.find((x) => x.id === r.templateId)!;
    const cap = r.hoursPerMonth * t.hourlyRateKes;
    hire = { id: uid("200"), orgId: session().orgId, templateId: t.id, template: { id: t.id, name: t.title, title: t.title, avatar: t.avatar, category: t.category, hourlyRateKes: t.hourlyRateKes, evalScore: t.evalScore }, hiredBy: F.ME_USER.id,
      displayName: t.name, status: "active", budgetCapKes: cap, spentKes: 0, activeSeconds: 0, ...budgetHoursOf({ budgetCapKes: cap, spentKes: 0, activeSeconds: 0 }, t.hourlyRateKes), toolGrants: t.defaultTools, autoApprove: false, rating: null, notes: `Requested: ${r.reason}`, divisionId: null, activity: "idle", currentTaskTitle: null, createdAt: now(), updatedAt: now() };
    db.hires.unshift(hire);
  }
  Object.assign(r, { status: "approved", decidedBy: { id: F.ME_USER.id, name: F.ME_USER.name, email: F.ME_USER.email }, decidedAt: now(), decisionNote: (b?.note as string) ?? null, hireId: hire?.id ?? null });
  audit("hire_requests.approve", "hire_request", { hireId: hire?.id });
  return { request: r, hire, division: null };
});
on("POST", "/v1/hire-requests/:id/decline", (m, _q, b) => {
  need("hires.create");
  const r = db.hireRequests.find((x) => x.id === m[1]) ?? notFound("Hire request");
  if (String(b?.note ?? "").trim().length < 3) throw new MockHttpError(400, "validation_error", "Say why the request is declined");
  Object.assign(r, { status: "declined", decidedBy: { id: F.ME_USER.id, name: F.ME_USER.name, email: F.ME_USER.email }, decidedAt: now(), decisionNote: String(b?.note) });
  audit("hire_requests.decline", "hire_request", {});
  return { request: r };
});
on("POST", "/v1/hire-requests/:id/cancel", (m) => {
  need("hires.request");
  const r = db.hireRequests.find((x) => x.id === m[1]) ?? notFound("Hire request");
  if (r.status !== "pending") throw new MockHttpError(409, "request_closed", `Request is already ${r.status}`);
  Object.assign(r, { status: "cancelled", decidedAt: now() });
  return { request: r };
});

on("POST", "/v1/auth/accept-invitation", (_m, _q, b) => {
  if (String(b?.token ?? "").length < 20) throw new MockHttpError(400, "invalid_invitation", "Invitation is invalid or has expired");
  ls()?.setItem(LS_AUTH, "1");
  return me();
});

export async function mockRequest(method: string, url: string, body?: unknown): Promise<unknown> {
  const u = new URL(url, "http://mock.local");
  const path = u.pathname.replace(/^\/api/, "");
  await new Promise((r) => setTimeout(r, 120 + Math.random() * 180));
  ensureTicker();
  for (const [m, re, h] of routes) {
    if (m !== method) continue;
    const match = path.match(re);
    if (match) {
      const out = clone(h(match, u.searchParams, body as Body) ?? null);
      // Same rule as the api: benefit / financial fields only for roles with benefits.view.
      let seeMoney = true;
      try { seeMoney = can(session().role, "benefits.view"); } catch { /* signed out: public route */ }
      return seeMoney ? out : stripFinancial(out);
    }
  }
  throw new MockHttpError(404, "not_found", `No mock route for ${method} ${path}`);
}
