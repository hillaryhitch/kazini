/**
 * Wire -> view-model adapters for the real Kazini API (services/api).
 *
 * The api returns lean, normalised resources (envelopes like `{ hire }`, ids instead of names,
 * `{ items, nextCursor }` lists). Screens want display-ready shapes (`refName`, `template.category`,
 * `activity`, …). Everything here is pure: callers pass in a `Directory` of lookups (names of
 * hires, divisions, workflows, members, connectors) fetched once and cached by api.ts.
 *
 * Adapters are tolerant: a value already in view-model form passes through unchanged, so the
 * in-browser mock (NEXT_PUBLIC_KZ_MOCK=1) and the real api can share every screen.
 */
import type {
  AgentCategoryT, AgentTemplate, Approval, AuditLog, BillingSummary, Connector, Credential, Dashboard, Division,
  DivisionDetail, DivisionTemplate, EvalReport, Hire, HireDetail, HireRequest, Invoice, Me, Member, MemoryHealth, MemoryPolicyT,
  MemoryRecord, MemoryScopeT, Org, Role, Run, RunDetail, RunEventRecord, RunStatus, SpendLine, Task, Workflow,
} from "./types";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Raw = any;

export interface Directory {
  hires: Map<string, Raw>;
  divisions: Map<string, Raw>;
  workflows: Map<string, Raw>;
  members: Map<string, { name: string; email: string }>;
  templates: Map<string, Raw>;
  connectors: Map<string, Raw>;
  /** Runs that are queued, running or waiting for approval. */
  activeRuns: Raw[];
  /** Recent workflow runs (for last run / runs this month). */
  workflowRuns: Raw[];
  org: { id: string; name: string } | null;
  meId: string | null;
}
export const emptyDirectory = (): Directory => ({
  hires: new Map(), divisions: new Map(), workflows: new Map(), members: new Map(), templates: new Map(),
  connectors: new Map(), activeRuns: [], workflowRuns: [], org: null, meId: null,
});

const num = (v: unknown, d = 0) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? d : Number(v));
const str = (v: unknown, d = "") => (v === null || v === undefined ? d : String(v));
const IN_PROGRESS: RunStatus[] = ["queued", "running", "waiting_approval"];
const TERMINAL: RunStatus[] = ["succeeded", "failed", "cancelled", "budget_exhausted"];
export const isTerminal = (s: RunStatus) => TERMINAL.includes(s);

/** Unwraps `{ key: value }` envelopes; returns the input when it is not one. */
export function unwrap<T = Raw>(raw: Raw, key: string): T {
  return raw && typeof raw === "object" && key in raw && raw[key] && typeof raw[key] === "object" ? raw[key] : raw;
}
export function listItems<T = Raw>(raw: Raw): T[] {
  if (!raw) return [];
  return Array.isArray(raw) ? raw : Array.isArray(raw.items) ? raw.items : [];
}

/** Lenient JSON parse for `*Preview` strings (truncated previews stay strings). */
export function parsePreview(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!t || !(t.startsWith("{") || t.startsWith("["))) return v;
  try { return JSON.parse(t); } catch { return v; }
}

// ---------------------------------------------------------------- identity
export function adaptMe(raw: Raw): Me {
  const r = raw ?? {};
  const memberships = listItems(r.memberships).map((m: Raw) => ({
    orgId: m.orgId, orgName: m.orgName ?? m.name, orgSlug: m.orgSlug ?? m.slug, orgKind: m.orgKind ?? m.kind, role: m.role as Role,
  }));
  const orgRaw = r.org ?? r.currentOrg;
  const current = memberships.find((m: Me["memberships"][number]) => m.orgId === orgRaw?.id) ?? memberships[0];
  const org: Org = orgRaw ? adaptOrg(orgRaw) : {
    id: current?.orgId ?? "", name: current?.orgName ?? "No organisation", slug: current?.orgSlug ?? "", kind: current?.orgKind ?? "internal",
    markupPct: 0, currency: "KES", settings: {}, createdAt: new Date().toISOString(),
  };
  return {
    user: { id: r.user?.id, email: r.user?.email, name: r.user?.name ?? r.user?.email ?? "You", platformAdmin: Boolean(r.user?.platformAdmin) },
    memberships, org, role: (r.role ?? current?.role ?? "viewer") as Role, permissions: Array.isArray(r.permissions) ? r.permissions : [],
    csrfToken: str(r.csrfToken),
  };
}
export function adaptOrg(raw: Raw): Org {
  const o = unwrap(raw, "org");
  return { id: o.id, name: o.name, slug: o.slug, kind: o.kind ?? "internal", markupPct: num(o.markupPct), currency: "KES", settings: o.settings ?? {}, createdAt: o.createdAt ?? new Date().toISOString() };
}
export function adaptMembers(raw: Raw): Member[] {
  const members: Member[] = listItems(raw).map((m: Raw) => ({
    userId: m.userId, email: m.email, name: m.name || m.email, role: m.role, status: m.status ?? (m.disabled ? "disabled" : "active"),
    joinedAt: m.joinedAt, lastActiveAt: m.lastActiveAt ?? null,
  }));
  const invites: Member[] = (Array.isArray(raw?.invitations) ? raw.invitations : []).map((i: Raw) => ({
    userId: `invitation:${i.id}`, invitationId: i.id, email: i.email, name: i.email, role: i.role, status: "invited", joinedAt: i.expiresAt, lastActiveAt: null, expiresAt: i.expiresAt,
  }));
  return [...members, ...invites];
}

// ---------------------------------------------------------------- catalog
export function adaptEvalReport(raw: Raw): EvalReport | null {
  if (!raw || typeof raw !== "object") return null;
  return { ...raw };
}
/** Anything but the two harnesses is the Kazini loop. */
export const toHarness = (v: unknown): "native" | "opencode" | "handsfree" => (v === "opencode" || v === "handsfree" ? v : "native");
export function adaptTemplate(raw: Raw): AgentTemplate {
  const t = unwrap(raw, "template");
  return {
    id: t.id, orgId: t.orgId ?? null, name: t.name, title: t.title, avatar: t.avatar ?? null, summary: t.summary ?? "", skills: t.skills ?? [],
    systemPrompt: t.systemPrompt ?? "", defaultTools: t.defaultTools ?? [], hourlyRateKes: num(t.hourlyRateKes), model: t.model ?? "",
    category: t.category, features: t.features ?? [], harness: toHarness(t.harness), evalScore: t.evalScore === null || t.evalScore === undefined ? null : num(t.evalScore), evalReport: adaptEvalReport(t.evalReport),
    version: num(t.version, 1), published: t.published !== false, createdAt: t.createdAt,
    hiresInOrg: raw?.stats?.hiresInOrg ?? t.hiresInOrg,
  };
}
export function adaptDivisionTemplate(raw: Raw): DivisionTemplate {
  const roles = (raw.structure?.roles ?? []).map((r: Raw) => ({ key: r.key, title: r.title, templateId: r.templateId, reportsTo: r.reportsTo ?? null, responsibilities: r.responsibilities ?? "", ...(r.hireId ? { hireId: r.hireId } : {}) }));
  return {
    id: raw.id, orgId: raw.orgId ?? null, name: raw.name, summary: raw.summary ?? "", structure: { roles }, defaultBudgetKes: num(raw.defaultBudgetKes),
    estimatedHourlyKes: raw.estimatedHourlyKes ?? raw.combinedHourlyRateKes,
  };
}

// ---------------------------------------------------------------- hires
function activityFor(hireId: string, runs: Raw[]): { activity: Hire["activity"]; currentTaskTitle: string | null } {
  const mine = runs.filter((r) => r.kind === "agent" && r.refId === hireId && IN_PROGRESS.includes(r.status));
  const waiting = mine.find((r) => r.status === "waiting_approval");
  const working = mine.find((r) => r.status !== "waiting_approval");
  const r = working ?? waiting;
  return { activity: working ? "working" : waiting ? "waiting_approval" : "idle", currentTaskTitle: r ? str(r.taskTitle ?? r.input?.title, "") || null : null };
}
/** Budget hours from the api, or derived from KES (mock / older api). */
export function budgetHoursOf(h: Raw, rate: number) {
  if (h.budgetHours !== undefined) {
    return { budgetHours: num(h.budgetHours), budgetHoursUsed: num(h.budgetHoursUsed ?? h.activeHours), budgetHoursRemaining: num(h.budgetHoursRemaining), budgetUsedPct: num(h.budgetUsedPct) };
  }
  const used = num(h.activeSeconds) / 3600;
  const spent = num(h.spentKes);
  const eff = used > 0.01 && spent > 0 ? spent / used : rate;
  const total = eff > 0 ? num(h.budgetCapKes) / eff : 0;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return { budgetHours: r2(total), budgetHoursUsed: r2(used), budgetHoursRemaining: r2(Math.max(0, total - used)), budgetUsedPct: num(h.budgetCapKes) > 0 ? Math.min(100, Math.round((spent / num(h.budgetCapKes)) * 1000) / 10) : 0 };
}
export function adaptHire(raw: Raw, dir: Directory, runs: Raw[] = dir.activeRuns): Hire {
  const h = unwrap(raw, "hire");
  if (h.template && "hourlyRateKes" in h.template && "activity" in h) return { ...budgetHoursOf(h, num(h.template.hourlyRateKes)), ...h } as Hire; // already a view-model
  const tpl = dir.templates.get(h.templateId);
  const t = h.template ?? tpl ?? {};
  const act = activityFor(h.id, runs);
  return {
    id: h.id, orgId: h.orgId, templateId: h.templateId,
    harness: toHarness(h.harness ?? t.harness ?? tpl?.harness), harnessOverride: h.harnessOverride ?? null,
    template: {
      id: h.templateId, name: t.title ?? t.name ?? "Agent", title: t.title ?? "", avatar: t.avatar ?? null,
      category: (t.category ?? tpl?.category ?? "research") as AgentCategoryT,
      hourlyRateKes: num(h.hourlyRateKes ?? tpl?.hourlyRateKes), evalScore: tpl?.evalScore ?? null, features: t.features ?? tpl?.features ?? [], harness: toHarness(h.harness ?? t.harness ?? tpl?.harness), model: t.model ?? tpl?.model,
    },
    hiredBy: h.hiredBy, displayName: h.displayName, status: h.status, budgetCapKes: num(h.budgetCapKes), spentKes: num(h.spentKes),
    activeSeconds: num(h.activeSeconds), ...budgetHoursOf(h, num(h.hourlyRateKes ?? tpl?.hourlyRateKes)),
    toolGrants: h.toolGrants ?? [], autoApprove: Boolean(h.autoApprove), rating: h.rating ?? null,
    notes: h.notes ?? null, divisionId: h.divisionId ?? null, activity: h.status === "active" ? act.activity : "idle", currentTaskTitle: h.status === "active" ? act.currentTaskTitle : null,
    createdAt: h.createdAt, updatedAt: h.updatedAt,
  };
}
export function adaptHireDetail(raw: Raw, dir: Directory): HireDetail {
  if (raw && !raw.hire && raw.stats && "tasksCompleted" in raw.stats) return raw as HireDetail;
  const recentRaw = listItems(raw.recentRuns);
  const d2: Directory = { ...dir, templates: new Map(dir.templates) };
  if (raw.template?.id) d2.templates.set(raw.template.id, raw.template);
  const hire = adaptHire({ ...raw.hire, template: raw.hire?.template ?? raw.template }, d2, [...recentRaw, ...dir.activeRuns]);
  hire.template.evalScore = raw.template?.evalScore ?? hire.template.evalScore;
  hire.template.features = raw.template?.features ?? hire.template.features ?? [];
  const recentRuns = recentRaw.map((r) => adaptRun(r, dir));
  const finished = recentRaw.filter((r) => r.startedAt && r.finishedAt);
  const avgMs = finished.length ? finished.reduce((s, r) => s + (Date.parse(r.finishedAt) - Date.parse(r.startedAt)), 0) / finished.length : 0;
  const s = raw.stats ?? {};
  return {
    ...hire,
    stats: {
      tasksCompleted: num(s.succeeded), tasksOpen: recentRaw.filter((r) => IN_PROGRESS.includes(r.status)).length,
      hoursThisMonth: num(s.activeHours), spentThisMonthKes: num(s.spentKes), avgRunMinutes: Math.round(avgMs / 6000) / 10,
    },
    recentRuns,
    successRate: s.successRate ?? null, runCount: num(s.runs), tokenCostUsd: num(s.tokenCostUsd),
  };
}

// ---------------------------------------------------------------- runs
export function refNameOf(kind: string, refId: string, dir: Directory): string {
  if (kind === "agent") return dir.hires.get(refId)?.displayName ?? "Agent";
  if (kind === "division") return dir.divisions.get(refId)?.name ?? "Division";
  return dir.workflows.get(refId)?.name ?? "Workflow";
}
function runTitle(r: Raw, task?: Raw): string | null {
  const t = task?.title ?? r.taskTitle ?? r.input?.title;
  if (t) return String(t);
  if (r.kind === "division" && r.input?.goal) return String(r.input.goal);
  return null;
}
export function adaptRun(raw: Raw, dir: Directory, task?: Raw): Run {
  const r = unwrap(raw, "run");
  if ("refName" in r && "inputTokens" in r) return r as Run;
  return {
    id: r.id, kind: r.kind, refId: r.refId, refName: refNameOf(r.kind, r.refId, dir), taskId: r.taskId ?? null, taskTitle: runTitle(r, task),
    parentRunId: r.parentRunId ?? null, status: r.status, input: r.input ?? {}, output: r.output ?? null, error: r.error ?? null,
    startedAt: r.startedAt ?? null, finishedAt: r.finishedAt ?? null, activeSeconds: num(r.activeSeconds), costUsd: num(r.costUsd),
    chargeKes: num(r.chargeKes), inputTokens: num(r.inputTokens), outputTokens: num(r.outputTokens), createdAt: r.createdAt,
    workflowVersion: r.workflowVersion ?? null,
  };
}

/** Maps runtime event payloads onto the keys the timeline renders, keeping the originals. */
export function normalizeEvent(raw: Raw, dir?: Directory): RunEventRecord {
  const e = raw as RunEventRecord;
  const d: Record<string, unknown> = { ...(e.data ?? {}) };
  switch (e.type) {
    case "node_started":
    case "node_finished":
      d.nodeName ??= d.name;
      d.nodeType ??= d.type;
      if (e.type === "node_finished") d.output ??= parsePreview(d.outputPreview);
      break;
    case "llm_call":
      if (d.costUsd === undefined) d.costUsd = (num(d.inputTokens) * 2 + num(d.outputTokens) * 10) / 1e6;
      if (!d.preview && Array.isArray(d.toolCalls) && d.toolCalls.length) d.preview = `Decided to call ${(d.toolCalls as string[]).join(", ")}`;
      break;
    case "tool_call":
      d.input ??= parsePreview(d.inputPreview);
      d.tool ??= d.connector && d.action ? `${d.connector}.${d.action}` : d.tool;
      break;
    case "tool_result":
      d.output ??= parsePreview(d.preview);
      break;
    case "delegation":
      if (d.phase === "delegated") { d.toName ??= d.memberName ?? d.roleKey; d.fromName ??= "The lead"; }
      if (d.phase === "completed") { d.toName ??= d.memberName ?? String(d.roleKey ?? "").replace(/_/g, " "); }
      break;
    case "approval_requested":
      d.reason ??= d.message;
      d.hireName ??= d.name;
      break;
    case "approval_resolved":
      d.decision ??= d.status === "rejected" ? "rejected" : d.status === "expired" ? "expired" : "approved";
      d.by ??= (d.decidedBy && dir?.members.get(String(d.decidedBy))?.name) || (d.nodeId ? "the workflow" : "a reviewer");
      break;
    case "message":
      d.text ??= d.preview;
      d.from ??= d.role === "assistant" ? "Agent" : d.role ? String(d.role) : "Agent";
      break;
    case "memory_retrieved": {
      const items = (Array.isArray(d.results) ? d.results : Array.isArray(d.items) ? d.items : []) as Array<Record<string, unknown>>;
      d.results = items.map((x) => ({ ...x, score: num(x.score), preview: str(x.preview ?? x.content).slice(0, 200) }));
      d.topK ??= d.count ?? items.length;
      d.namespaces ??= new Set(items.map((x) => String(x.namespace ?? ""))).size || 1;
      break;
    }
    case "memory_written": {
      const st = (d.strategies ?? d.byStrategy ?? {}) as Record<string, number>;
      d.strategies = Object.fromEntries(Object.entries(st).filter(([, v]) => num(v) > 0));
      break;
    }
    default:
  }
  return { id: e.id ?? `${e.runId}:${e.seq}`, runId: e.runId, seq: num(e.seq), type: e.type, data: d, at: e.at };
}

export function adaptRunDetail(raw: Raw, dir: Directory): RunDetail {
  if (!raw.run && Array.isArray(raw.events) && "refName" in raw) return { ...(raw as RunDetail), events: (raw as RunDetail).events.map((e) => normalizeEvent(e, dir)) };
  const run = adaptRun(raw.run, dir, raw.task ?? undefined);
  const events = listItems(raw.events).map((e) => normalizeEvent(e, dir));
  const llm = events.filter((e) => e.type === "llm_call");
  run.inputTokens ||= llm.reduce((s, e) => s + num(e.data.inputTokens), 0);
  run.outputTokens ||= llm.reduce((s, e) => s + num(e.data.outputTokens), 0);
  return {
    ...run, harness: toHarness(raw.harness ?? raw.run?.harness), events,
    children: listItems(raw.children).map((c) => adaptRun(c, dir)),
    pendingApprovals: listItems(raw.approvals).filter((a: Raw) => a.status === "pending").map((a: Raw) => ({ id: a.id, reason: str(a.reason), desktop: a.action?.connector === "desktop" })),
    usage: raw.usage ? {
      byAgent: listItems(raw.usage.byAgent).map((u: Raw) => ({ hireId: u.hireId ?? null, displayName: str(u.displayName), role: u.role ?? null, activeMinutes: num(u.activeMinutes), calls: num(u.calls), hourlyRateKes: u.hourlyRateKes ?? undefined, chargeKes: u.chargeKes === undefined ? undefined : num(u.chargeKes) })),
      totalActiveMinutes: num(raw.usage.totalActiveMinutes), totalChargeKes: raw.usage.totalChargeKes === undefined ? undefined : num(raw.usage.totalChargeKes),
    } : undefined,
  };
}

export function adaptTask(raw: Raw): Task {
  const t = raw;
  const result = t.result && typeof t.result === "object" ? { ...t.result } : t.result ? { summary: String(t.result) } : null;
  if (result && !result.markdown && typeof result.result === "string") result.markdown = result.result;
  return {
    id: t.id, divisionId: t.divisionId ?? null, hireId: t.hireId ?? null, parentTaskId: t.parentTaskId ?? null, title: t.title, description: t.description ?? "",
    status: t.status, result, createdByUserId: t.createdByUserId ?? null, createdByHireId: t.createdByHireId ?? null, createdAt: t.createdAt, updatedAt: t.updatedAt,
  };
}
function flattenTasks(nodes: Raw[]): Raw[] {
  return nodes.flatMap((n) => [n, ...flattenTasks(Array.isArray(n.children) ? n.children : [])]);
}

// ---------------------------------------------------------------- divisions
export function adaptDivision(raw: Raw, tasks?: Raw[]): Division {
  const d = unwrap(raw, "division");
  if ("memberCount" in d && "progress" in d) return { ...d, budgetUsedPct: d.budgetUsedPct ?? (num(d.budgetCapKes) > 0 ? Math.min(100, (num(d.spentKes) / num(d.budgetCapKes)) * 100) : 0) } as Division;
  const sub = (tasks ?? []).filter((t) => t.parentTaskId);
  return {
    budgetUsedPct: d.budgetUsedPct !== undefined ? num(d.budgetUsedPct) : num(d.budgetCapKes) > 0 ? Math.min(100, (num(d.spentKes) / num(d.budgetCapKes)) * 100) : 0,
    id: d.id, orgId: d.orgId, templateId: d.templateId ?? null, name: d.name, goal: d.goal, status: d.status, budgetCapKes: num(d.budgetCapKes),
    spentKes: num(d.spentKes), structure: { roles: (d.structure?.roles ?? []).map((r: Raw) => ({ ...r, reportsTo: r.reportsTo ?? null, responsibilities: r.responsibilities ?? "" })) },
    leadHireId: d.leadHireId ?? null, memberCount: (d.structure?.roles ?? []).length,
    progress: { done: sub.filter((t) => t.status === "done").length, total: sub.length }, createdAt: d.createdAt, updatedAt: d.updatedAt,
  };
}
export function adaptDivisionDetail(raw: Raw, dir: Directory, divisionRun?: Raw): DivisionDetail {
  if (!raw.division && Array.isArray(raw.members)) return raw as DivisionDetail;
  const runsRaw = listItems(raw.runs);
  const tasksRaw = flattenTasks(listItems(raw.tasks));
  const division = adaptDivision(raw.division, tasksRaw);
  const members = listItems(raw.orgChart).filter((m: Raw) => m.hire).map((m: Raw) => ({
    roleKey: m.key, title: m.title, reportsTo: m.reportsTo ?? null, responsibilities: m.responsibilities ?? "", hire: adaptHire(m.hire, dir, [...runsRaw, ...dir.activeRuns]),
  }));
  const lastDivRun = runsRaw.find((r) => r.kind === "division" && r.status === "succeeded" && r.output?.report);
  const root = [...tasksRaw].reverse().find((t) => !t.parentTaskId && typeof t.result?.result === "string");
  const report = (lastDivRun?.output?.report as string | undefined) ?? (root?.result?.result as string | undefined) ?? null;
  return {
    ...division,
    members,
    tasks: tasksRaw.map(adaptTask),
    runs: runsRaw.map((r) => adaptRun(r, dir)),
    activity: divisionRun ? listItems(divisionRun.events).map((e) => normalizeEvent(e, dir)).slice(-60) : [],
    report,
    activeSeconds: members.reduce((s: number, m: { hire: Hire }) => s + m.hire.activeSeconds, 0),
  };
}

// ---------------------------------------------------------------- approvals
const PSEUDO: Record<string, { connectorName: string; actionName: string }> = {
  "workflow/human.approval": { connectorName: "Workflow", actionName: "Approve a workflow step" },
  "kazini/ask_human": { connectorName: "Kazini", actionName: "Answer a question" },
};
export function adaptApproval(raw: Raw, dir: Directory): Approval {
  const a = unwrap(raw, "approval");
  if ("connectorName" in a && "context" in a) return a as Approval;
  const key = `${a.action?.connector}/${a.action?.action}`;
  const conn = dir.connectors.get(a.action?.connector);
  const act = conn?.actions?.find((x: Raw) => x.key === a.action?.action);
  const pseudo = PSEUDO[key];
  const hire = a.requestedByHireId ? dir.hires.get(a.requestedByHireId) : null;
  const kind = a.run?.kind ?? (hire ? "agent" : "workflow");
  const refId = a.run?.refId;
  return {
    id: a.id, runId: a.runId, requestedByHireId: a.requestedByHireId ?? null,
    requestedBy: a.requestedByHireId ? { hireId: a.requestedByHireId, displayName: a.hireDisplayName ?? hire?.displayName ?? "An agent", title: hire?.template?.title ?? "", templateId: hire?.templateId ?? "" } : null,
    action: { connector: str(a.action?.connector), action: str(a.action?.action), input: a.action?.input ?? {} },
    connectorName: pseudo?.connectorName ?? conn?.name ?? str(a.action?.connector), actionName: pseudo?.actionName ?? act?.name ?? str(a.action?.action).replace(/_/g, " "),
    risk: act?.risk ?? (pseudo ? "low" : "high"), reason: str(a.reason), status: a.status, decidedBy: a.decidedBy ?? null,
    decidedByName: a.decidedBy ? dir.members.get(a.decidedBy)?.name ?? null : null, decidedAt: a.decidedAt ?? null, comment: a.comment ?? null,
    context: { kind, refName: refId ? refNameOf(kind, refId, dir) : hire?.displayName ?? "Workflow", taskTitle: null }, createdAt: a.createdAt,
  };
}

// ---------------------------------------------------------------- workflows
export function adaptWorkflow(raw: Raw, dir: Directory): Workflow {
  const w = unwrap(raw, "workflow");
  if ("publishedVersion" in w && "createdByName" in w) return w as Workflow;
  const versions = listItems(raw?.versions);
  const published = num(w.version) > 0 ? num(w.version) : null;
  const latest = versions[0];
  // Edits after the latest publish (updated_at moves on PATCH; publish also bumps it, so allow a few seconds).
  const unpublished = published === null || (latest ? Date.parse(w.updatedAt) - Date.parse(latest.createdAt) > 3000 : false);
  const hook = raw?.webhook;
  const runs = dir.workflowRuns.filter((r) => r.refId === w.id);
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const last = runs[0];
  return {
    id: w.id, name: w.name, description: w.description ?? "", status: w.status,
    graph: w.graph ?? { nodes: [], edges: [] }, nodeCount: w.nodeCount ?? w.graph?.nodes?.length ?? 0,
    trigger: w.trigger ? { type: w.trigger.type, cron: w.trigger.config?.cron ?? w.trigger.cron, webhookUrl: hook?.path ? `/api${hook.path}` : w.trigger.webhookUrl } : null,
    version: published === null ? 1 : unpublished ? published + 1 : published, publishedVersion: published,
    createdBy: w.createdBy, createdByName: dir.members.get(w.createdBy)?.name ?? "A teammate", createdAt: w.createdAt, updatedAt: w.updatedAt,
    lastRun: last ? { id: last.id, status: last.status, at: last.createdAt } : null,
    runsThisMonth: runs.filter((r) => Date.parse(r.createdAt) >= monthStart.getTime()).length,
    hasUnpublishedChanges: unpublished,
    versions: versions.map((v: Raw) => ({ version: num(v.version), publishedBy: v.publishedBy, createdAt: v.createdAt })),
  };
}

// ---------------------------------------------------------------- connectors & credentials
export function adaptConnector(raw: Raw): Connector {
  const c = unwrap(raw, "connector");
  return { ...c, builtin: c.builtin ?? !c.custom, auth: { fields: [], ...(c.auth ?? { type: "none" }) }, actions: c.actions ?? [] };
}
export function adaptCredential(raw: Raw, dir: Directory): Credential {
  const c = unwrap(raw, "credential");
  return { id: c.id, name: c.name, connector: c.connector, type: c.type, maskedHint: c.maskedHint ?? "••••", createdAt: c.createdAt, createdByName: c.createdByName ?? dir.members.get(c.createdBy)?.name ?? "A teammate", lastUsedAt: c.lastUsedAt ?? null };
}

// ---------------------------------------------------------------- billing, audit, dashboard
function line(id: string, name: string, x: Raw, usdKes: number): SpendLine {
  return {
    id, name, chargeKes: num(x.chargeKes), costKes: x.costKes ?? num(x.tokenCostUsd) * usdKes, hours: x.hours ?? num(x.activeHours), runs: num(x.runs), humanEquivalentKes: num(x.humanEquivalentKes),
    activeMinutes: x.activeMinutes === undefined ? undefined : num(x.activeMinutes),
    members: Array.isArray(x.members) ? x.members.map((m: Raw) => ({ hireId: m.hireId, displayName: str(m.displayName), hourlyRateKes: num(m.hourlyRateKes), chargeKes: num(m.chargeKes), activeMinutes: num(m.activeMinutes) })) : undefined,
  };
}
export function adaptBilling(raw: Raw): BillingSummary {
  if (raw.from && raw.totals && "tokenCostKes" in raw.totals && Array.isArray(raw.byHire) && raw.byHire[0]?.id !== undefined) return raw as BillingSummary;
  const a = raw.assumptions ?? { humanHourlyRateKes: 1500, humanEffortMultiplier: 6, usdKesRate: 129 };
  const usdKes = num(a.usdKesRate, 129);
  const t = raw.totals ?? {};
  return {
    from: raw.period?.from ?? raw.from, to: raw.period?.to ?? raw.to, currency: "KES",
    assumptions: { humanHourlyRateKes: num(a.humanHourlyRateKes, 1500), humanEffortMultiplier: num(a.humanEffortMultiplier, 6), usdKesRate: usdKes },
    totals: {
      chargeKes: num(t.chargeKes), tokenCostKes: t.tokenCostKes ?? num(t.tokenCostUsd) * usdKes, tokenCostUsd: num(t.tokenCostUsd), activeHours: num(t.activeHours),
      humanEquivalentKes: num(t.humanEquivalentKes), humanEquivalentHours: num(t.humanEquivalentHours), hoursSaved: num(t.hoursSaved),
      inputTokens: num(t.inputTokens), outputTokens: num(t.outputTokens), runs: num(t.runs),
      marginKes: t.marginKes ?? num(t.chargeKes) - (t.tokenCostKes ?? num(t.tokenCostUsd) * usdKes),
      savingsKes: t.savingsKes ?? num(t.humanEquivalentKes) - num(t.chargeKes), llmCalls: num(t.llmCalls),
    },
    byHire: listItems(raw.byHire).map((x: Raw) => line(x.hireId ?? x.id, x.displayName ?? x.name, x, usdKes)),
    byDivision: listItems(raw.byDivision).map((x: Raw) => line(x.divisionId ?? x.id, x.name, x, usdKes)),
    byWorkflow: listItems(raw.byWorkflow).map((x: Raw) => line(x.workflowId ?? x.id, x.name, x, usdKes)),
    daily: fillDays(raw.period?.from ?? raw.from, raw.period?.to ?? raw.to, listItems(raw.daily).map((x: Raw) => ({
      date: x.date, chargeKes: num(x.chargeKes), tokenCostKes: x.tokenCostKes ?? num(x.tokenCostUsd) * usdKes,
      humanEquivalentKes: x.humanEquivalentKes ?? num(x.activeHours) * num(a.humanEffortMultiplier, 6) * num(a.humanHourlyRateKes, 1500),
    }))),
  };
}
/** The api only returns days with usage; charts need every day in the range (zero-filled, UTC dates). */
export function fillDays<T extends { date: string; chargeKes: number; tokenCostKes: number; humanEquivalentKes: number }>(from: string | undefined, to: string | undefined, days: T[]): T[] {
  if (!from || !to) return days;
  const byDate = new Map(days.map((d) => [d.date, d]));
  const out: T[] = [];
  const start = Date.UTC(new Date(from).getUTCFullYear(), new Date(from).getUTCMonth(), new Date(from).getUTCDate());
  const end = Date.parse(to);
  for (let t = start; t <= end && out.length < 400; t += 864e5) {
    const date = new Date(t).toISOString().slice(0, 10);
    out.push(byDate.get(date) ?? ({ date, chargeKes: 0, tokenCostKes: 0, humanEquivalentKes: 0 } as T));
  }
  return out;
}
const monthName = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
export function adaptInvoice(raw: Raw): Invoice {
  const i = unwrap(raw, "invoice");
  if ("number" in i) return i as Invoice;
  const start = new Date(i.periodStart);
  return {
    id: i.id, number: `INV-${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, "0")}`, periodStart: i.periodStart, periodEnd: i.periodEnd,
    totalKes: num(i.totalKes), status: i.status, issuedAt: i.status === "draft" ? null : i.createdAt ?? null, label: monthName(i.periodStart),
    lines: listItems(i.lines).map((l: Raw) => ({
      description: str(l.description), quantity: num(l.quantity ?? l.hours), unit: l.unit ?? (l.kind === "llm_usage" ? "usage" : "agent-hours"),
      unitKes: l.unitKes ?? (num(l.hours) > 0 ? num(l.amountKes) / num(l.hours) : num(l.amountKes)), amountKes: num(l.amountKes),
    })),
  };
}
export function adaptAudit(raw: Raw, dir: Directory): AuditLog {
  if ("actorName" in raw) return raw as AuditLog;
  const actorName = raw.actorUserId ? dir.members.get(raw.actorUserId)?.name ?? "Former member" : raw.actorHireId ? dir.hires.get(raw.actorHireId)?.displayName ?? "Agent" : "System";
  return { id: raw.id, actorUserId: raw.actorUserId ?? null, actorHireId: raw.actorHireId ?? null, actorName, action: raw.action, targetType: raw.targetType ?? "", targetId: raw.targetId ?? null, ip: raw.ip ?? null, data: raw.data ?? {}, at: raw.at };
}

const VERB: Record<RunStatus, string> = {
  queued: "was given", running: "is working on", waiting_approval: "is waiting for approval on", succeeded: "finished",
  failed: "couldn't finish", cancelled: "stopped", budget_exhausted: "ran out of budget on",
};
export function adaptUsage(raw: Raw, dir: Directory): Dashboard["usage"] {
  const u = raw ?? {};
  return {
    myRuns30d: num(u.myRuns30d), myRunsInProgress: num(u.myRunsInProgress), myAgentHours30d: num(u.myAgentHours30d),
    myRunsByStatus: u.myRunsByStatus ?? {}, myTasksByStatus: u.myTasksByStatus ?? {}, myPendingRequests: num(u.myPendingRequests),
    myRecentRuns: listItems(u.myRecentRuns).map((r: Raw) => adaptRun(r, dir)),
    hires: listItems(u.hires).map((h: Raw) => ({
      id: h.id, displayName: str(h.displayName), status: h.status ?? "active", templateId: str(h.templateId), divisionId: h.divisionId ?? null,
      activeHours: num(h.activeHours), budgetHours: num(h.budgetHours), budgetHoursUsed: num(h.budgetHoursUsed ?? h.activeHours),
      budgetHoursRemaining: num(h.budgetHoursRemaining), budgetUsedPct: num(h.budgetUsedPct),
    })),
  };
}
export function adaptDashboard(raw: Raw, dir: Directory, billing?: BillingSummary | null): Dashboard {
  if ("divisionsWorking" in raw) return raw as Dashboard;
  const recent = listItems(raw.recentRuns);
  const activity = recent.map((r: Raw) => {
    const run = adaptRun(r, dir);
    const title = run.taskTitle ? `"${run.taskTitle.length > 70 ? run.taskTitle.slice(0, 68) + "…" : run.taskTitle}"` : run.kind === "workflow" ? "a run" : "a task";
    const hire = r.kind === "agent" ? dir.hires.get(r.refId) : null;
    const parentDivision = hire?.divisionId ? dir.divisions.get(hire.divisionId) : null;
    return {
      id: r.id, at: r.finishedAt ?? r.startedAt ?? r.createdAt, type: (r.status === "succeeded" ? "message" : r.status === "waiting_approval" ? "approval_requested" : r.status === "failed" ? "error" : "log") as Dashboard["activity"][number]["type"],
      actor: r.kind === "agent" ? { kind: "hire" as const, id: r.refId, name: run.refName, templateId: hire?.templateId } : { kind: "system" as const, id: null, name: run.refName },
      summary: r.kind === "agent" ? `${VERB[run.status as RunStatus]} ${title}` : `${run.refName} ${VERB[run.status as RunStatus]} ${r.kind === "division" ? "its goal" : "a run"}`,
      ref: parentDivision ? { kind: "division" as const, id: parentDivision.id, name: parentDivision.name } : { kind: "run" as const, id: r.id, name: r.kind === "agent" ? (run.taskTitle ?? "Open run") : run.refName },
    };
  });
  return {
    view: raw.view === "usage" ? "usage" : "benefits", usage: adaptUsage(raw.usage, dir),
    activeHires: num(raw.activeHires), divisionsWorking: num(raw.activeDivisions), hoursThisMonth: num(raw.agentHours30d), hoursLastMonth: null,
    spendKesThisMonth: num(raw.spendMonthToDateKes ?? raw.spend30dKes), humanEquivalentKes: num(raw.humanEquivalentKes30d), hoursSaved: num(raw.hoursSaved30d),
    pendingApprovals: num(raw.pendingApprovals), runsToday: num(raw.runsToday),
    spendSeries: (billing?.daily ?? []).map((d) => ({ date: d.date, chargeKes: d.chargeKes, humanEquivalentKes: d.humanEquivalentKes })),
    activity,
    topHires: listItems(raw.topHires).map((h: Raw) => ({ hireId: h.id ?? h.hireId, displayName: h.displayName, templateId: dir.hires.get(h.id)?.templateId ?? "", title: dir.hires.get(h.id)?.template?.title ?? "", hours: num(h.activeHours), chargeKes: num(h.spentKes) })),
    spend30dKes: num(raw.spend30dKes), savings30dKes: num(raw.savings30dKes), successRate30d: raw.successRate30d ?? null, runsInProgress: num(raw.runsInProgress), activeMemories: num(raw.activeMemories),
  };
}

// ---------------------------------------------------------------- hire requests
export function adaptHireRequest(raw: Raw): HireRequest {
  const r = unwrap(raw, "request");
  return {
    id: r.id, kind: r.kind ?? (r.templateId ? "agent" : "division"), templateId: r.templateId ?? null, divisionTemplateId: r.divisionTemplateId ?? null,
    template: r.template ?? null, divisionTemplate: r.divisionTemplate ?? null, reason: str(r.reason), hoursPerMonth: num(r.hoursPerMonth),
    neededBy: r.neededBy ?? null, status: r.status, requestedBy: r.requestedBy ?? null, decidedBy: r.decidedBy ?? null, decidedAt: r.decidedAt ?? null,
    decisionNote: r.decisionNote ?? null, hireId: r.hireId ?? null, divisionId: r.divisionId ?? null, createdAt: r.createdAt,
  };
}

// ---------------------------------------------------------------- memory
export function scopeOfNamespace(ns: string): { scope: MemoryScopeT; scopeId: string | null } {
  const [scope, id] = ns.split("/");
  return { scope: (["org", "division", "hire", "user", "workflow"].includes(scope ?? "") ? scope : "org") as MemoryScopeT, scopeId: id ?? null };
}
export function scopeName(scope: MemoryScopeT, scopeId: string | null, dir: Directory): string {
  if (!scopeId) return "Organisation";
  if (scope === "hire") return dir.hires.get(scopeId)?.displayName ?? "Former agent";
  if (scope === "division") return dir.divisions.get(scopeId)?.name ?? "Former division";
  if (scope === "workflow") return dir.workflows.get(scopeId)?.name ?? "Deleted workflow";
  if (scope === "user") return scopeId === dir.meId ? "You" : dir.members.get(scopeId)?.name ?? "Former member";
  return dir.org?.name ?? "Organisation";
}
export function adaptMemory(raw: Raw, dir: Directory): MemoryRecord {
  const m = unwrap(raw, "memory");
  if ("scopeName" in m) return m as MemoryRecord;
  const ns = scopeOfNamespace(str(m.namespace));
  const scope = (m.scope ?? ns.scope) as MemoryScopeT;
  const scopeId = m.scopeId ?? ns.scopeId;
  const red = (m.metadata?.redactions ?? null) as Record<string, number> | null;
  const redactions = red && Object.values(red).some((v) => num(v) > 0) ? Object.fromEntries(Object.entries(red).filter(([, v]) => num(v) > 0)) : null;
  const isHit = m.score !== undefined && m.importance === undefined;
  return {
    id: m.id, namespace: m.namespace, scope, scopeId, scopeName: scopeName(scope, scopeId, dir), strategy: m.strategy, content: str(m.content),
    importance: num(m.importance, 0.5), confidence: num(m.confidence, 0.7), trust: m.trust ?? "unverified", source: m.source ?? { kind: "extracted" },
    status: m.status ?? "active", supersededBy: m.supersededBy ?? null, expiresAt: m.expiresAt ?? null, lastAccessedAt: m.lastAccessedAt ?? null,
    accessCount: num(m.accessCount), redactions, createdAt: m.createdAt, updatedAt: m.updatedAt ?? m.createdAt,
    ...(isHit ? { score: num(m.score), partial: true } : {}), edited: Boolean(m.metadata?.editedBy), mergedCount: num(m.metadata?.mergedCount),
  };
}
export function adaptMemoryHealth(raw: Raw, dir: Directory): MemoryHealth {
  if (raw.totals && raw.shortTerm && Array.isArray(raw.byNamespace) && raw.byNamespace.every((n: Raw) => "name" in n)) return raw as MemoryHealth;
  const t = raw.totals ?? {};
  return {
    policy: adaptPolicy(raw.policy ?? {}),
    totals: { active: num(t.active), superseded: num(t.superseded), deleted: num(t.deleted), stale: num(t.stale), expiringSoon: num(t.expiringSoon), nearDuplicates: num(t.nearDuplicates) },
    byNamespace: listItems(raw.byNamespace).map((n: Raw) => {
      const s = scopeOfNamespace(n.namespace);
      return { namespace: n.namespace, scope: (n.scope ?? s.scope) as MemoryScopeT, count: num(n.count), name: n.name ?? scopeName((n.scope ?? s.scope) as MemoryScopeT, s.scopeId, dir) };
    }),
    byStrategy: { semantic: 0, preference: 0, summary: 0, episodic: 0, ...(raw.byStrategy ?? {}) },
    byTrust: { verified: 0, unverified: 0, ...(raw.byTrust ?? {}) },
    redactions: raw.redactions ?? {},
    shortTerm: { events: num(raw.shortTerm?.events), sessions: num(raw.shortTerm?.sessions), tokens: num(raw.shortTerm?.tokens) },
    lastPurgeAt: raw.lastPurgeAt ?? null, generatedAt: raw.generatedAt ?? new Date().toISOString(),
  };
}
export function adaptPolicy(raw: Raw): MemoryPolicyT {
  const p = unwrap(raw, "policy");
  return { enabled: p.enabled !== false, shortTermTtlDays: num(p.shortTermTtlDays, 30), longTermTtlDays: p.longTermTtlDays ?? null, allowPersonalData: Boolean(p.allowPersonalData) };
}

// ---------------------------------------------------------------- agent trail (§15)
export function adaptTrailEntry(raw: Raw): import("./types").TrailEntry {
  const e = unwrap(raw, "entry");
  return {
    id: e.id, seq: num(e.seq), runId: e.runId ?? null, rootRunId: e.rootRunId ?? e.runId ?? null, divisionId: e.divisionId ?? null, workflowId: e.workflowId ?? null, hireId: e.hireId ?? null, kind: e.kind, actor: e.actor ?? "agent",
    summary: str(e.summary), data: e.data ?? {}, createdAt: e.createdAt ?? e.at, hasSensitive: Boolean(e.hasSensitive ?? e.sensitive),
    ...(raw?.sensitive !== undefined || e.sensitive !== undefined ? { sensitive: raw?.sensitive ?? e.sensitive ?? null } : {}),
  };
}
