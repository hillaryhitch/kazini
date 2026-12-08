/** API representations (camelCase, ISO dates, never secrets). */
import type {
  agentTemplates, approvals, credentials, divisions, divisionTemplates, hires, invoices, memoryRecords, orgs, runEvents,
  runs, tasks, workflows,
} from "../db/schema.js";
import { remainingKes } from "./runs.js";

type Row<T extends { $inferSelect: unknown }> = T["$inferSelect"];
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export const orgOut = (o: Row<typeof orgs>) => ({
  id: o.id, name: o.name, slug: o.slug, kind: o.kind, markupPct: Number(o.markupPct), currency: o.currency,
  settings: o.settings, createdAt: iso(o.createdAt),
});

export const templateOut = (t: Row<typeof agentTemplates>, opts: { withPrompt?: boolean } = {}) => ({
  id: t.id, orgId: t.orgId, slug: t.slug, name: t.name, title: t.title, avatar: t.avatar, summary: t.summary,
  skills: t.skills, ...(opts.withPrompt ? { systemPrompt: t.systemPrompt } : {}), defaultTools: t.defaultTools,
  hourlyRateKes: Number(t.hourlyRateKes), model: t.model, category: t.category, features: t.features ?? [], requiredConnections: t.requiredConnections ?? [], harness: t.harness,
  evalScore: t.evalScore === null ? null : Number(t.evalScore), evalReport: t.evalReport, version: t.version,
  published: t.published, scope: t.orgId ? "tenant" : "global", createdAt: iso(t.createdAt),
  kind: t.kind, risk: t.risk, dataAccess: t.dataAccess ?? [],
  // Never the full URL (it may carry a token in its query string): type, host and test status only.
  imported: t.kind === "imported" && t.importSource ? { type: t.importSource.type, host: importHost(t.importSource.config), tested: Boolean(t.importSource.test?.ok) } : null,
});

export function importHost(config: Record<string, unknown>): string | null {
  for (const k of ["cardUrl", "url", "baseUrl", "tokenEndpoint"]) {
    const v = config[k];
    if (typeof v === "string") {
      try { return new URL(v).host; } catch { /* next */ }
    }
  }
  if (typeof config.agentRuntimeArn === "string") return `bedrock-agentcore (${config.agentRuntimeArn.split(":")[3] ?? "aws"})`;
  if (typeof config.resource === "string") return "vertex-ai";
  if (typeof config.engine === "string") return "agentspace";
  return null;
}

/**
 * Budget in agent-hours (usage terms everyone may see; the KES fields are owner/admin only).
 * The effective rate is what this hire has actually been charged per active hour (markup included),
 * falling back to its hourly rate before it has worked.
 */
export function budgetHours(h: Pick<Row<typeof hires>, "budgetCapKes" | "spentKes" | "activeSeconds" | "hourlyRateKes">) {
  const used = Number(h.activeSeconds) / 3600;
  const spent = Number(h.spentKes);
  const rate = used > 0.01 && spent > 0 ? spent / used : Number(h.hourlyRateKes);
  const cap = Number(h.budgetCapKes);
  const total = rate > 0 ? cap / rate : 0;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    budgetHours: r2(total), budgetHoursUsed: r2(used), budgetHoursRemaining: r2(Math.max(0, total - used)),
    budgetUsedPct: cap > 0 ? Math.min(100, Math.round((spent / cap) * 1000) / 10) : 0,
  };
}

export const hireOut = (h: Row<typeof hires>, template?: Pick<Row<typeof agentTemplates>, "name" | "title" | "avatar" | "category" | "harness"> | null) => ({
  id: h.id, orgId: h.orgId, templateId: h.templateId, divisionId: h.divisionId, hiredBy: h.hiredBy,
  displayName: h.displayName, status: h.status, hourlyRateKes: Number(h.hourlyRateKes),
  budgetCapKes: Number(h.budgetCapKes), spentKes: Number(h.spentKes), budgetRemainingKes: remainingKes(h.budgetCapKes, h.spentKes),
  activeSeconds: Number(h.activeSeconds), activeHours: Math.round((Number(h.activeSeconds) / 3600) * 100) / 100, ...budgetHours(h),
  toolGrants: h.toolGrants, autoApprove: h.autoApprove, rating: h.rating === null ? null : Number(h.rating), notes: h.notes,
  harnessOverride: h.harness ?? null,
  ...(template ? { harness: h.harness ?? template.harness } : {}),
  ...(template ? { template: { name: template.name, title: template.title, avatar: template.avatar, category: template.category, harness: template.harness } } : {}),
  createdAt: iso(h.createdAt), updatedAt: iso(h.updatedAt),
});

export const divisionTemplateOut = (d: Row<typeof divisionTemplates>) => ({
  id: d.id, orgId: d.orgId, slug: d.slug, name: d.name, summary: d.summary, structure: d.structure,
  defaultBudgetKes: Number(d.defaultBudgetKes), showcase: d.showcase, scope: d.orgId ? "tenant" : "global",
});

export const divisionOut = (d: Row<typeof divisions>) => ({
  id: d.id, orgId: d.orgId, templateId: d.templateId, name: d.name, goal: d.goal, status: d.status,
  budgetCapKes: Number(d.budgetCapKes), spentKes: Number(d.spentKes), budgetRemainingKes: remainingKes(d.budgetCapKes, d.spentKes),
  budgetUsedPct: Number(d.budgetCapKes) > 0 ? Math.min(100, Math.round((Number(d.spentKes) / Number(d.budgetCapKes)) * 1000) / 10) : 0,
  structure: d.structure, leadHireId: d.leadHireId, createdAt: iso(d.createdAt), updatedAt: iso(d.updatedAt),
});

export const taskOut = (t: Row<typeof tasks>) => ({
  id: t.id, orgId: t.orgId, divisionId: t.divisionId, hireId: t.hireId, parentTaskId: t.parentTaskId, title: t.title,
  description: t.description, status: t.status, result: t.result ?? null, createdByUserId: t.createdByUserId,
  createdByHireId: t.createdByHireId, createdAt: iso(t.createdAt), updatedAt: iso(t.updatedAt),
});

export const runOut = (r: Row<typeof runs>) => ({
  id: r.id, orgId: r.orgId, kind: r.kind, refId: r.refId, taskId: r.taskId, parentRunId: r.parentRunId,
  workflowVersion: r.workflowVersion, status: r.status, input: r.input, output: r.output ?? null, error: r.error,
  startedAt: iso(r.startedAt), finishedAt: iso(r.finishedAt), activeSeconds: Number(r.activeSeconds),
  costUsd: Number(r.costUsd), chargeKes: Number(r.chargeKes), triggeredBy: r.triggeredBy,
  createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt),
});

export const runEventOut = (e: Row<typeof runEvents>) => ({ id: e.id, runId: e.runId, seq: e.seq, type: e.type, data: e.data, at: iso(e.at) });

export const approvalOut = (a: Row<typeof approvals>) => ({
  id: a.id, orgId: a.orgId, runId: a.runId, requestedByHireId: a.requestedByHireId, action: a.action, reason: a.reason,
  status: a.status, decidedBy: a.decidedBy, decidedAt: iso(a.decidedAt), comment: a.comment, createdAt: iso(a.createdAt),
});

export const workflowOut = (w: Row<typeof workflows>, opts: { withGraph?: boolean } = { withGraph: true }) => ({
  id: w.id, orgId: w.orgId, name: w.name, description: w.description, status: w.status,
  ...(opts.withGraph ? { graph: w.graph } : { nodeCount: (w.graph?.nodes ?? []).length }),
  trigger: w.trigger, version: w.version, createdBy: w.createdBy, createdAt: iso(w.createdAt), updatedAt: iso(w.updatedAt),
});

export const credentialOut = (c: Row<typeof credentials>) => ({
  id: c.id, orgId: c.orgId, name: c.name, connector: c.connector, type: c.type, maskedHint: c.maskedHint, scope: c.scope,
  createdBy: c.createdBy, createdAt: iso(c.createdAt), updatedAt: iso(c.updatedAt),
});

export const invoiceOut = (i: Row<typeof invoices>) => ({
  id: i.id, periodStart: iso(i.periodStart), periodEnd: iso(i.periodEnd), totalKes: Number(i.totalKes), lines: i.lines,
  status: i.status, createdAt: iso(i.createdAt),
});

export const memoryOut = (m: Row<typeof memoryRecords>) => ({
  id: m.id, namespace: m.namespace, scope: m.scope, scopeId: m.scopeId, strategy: m.strategy, content: m.content,
  importance: Number(m.importance), confidence: Number(m.confidence), trust: m.trust, source: m.source, metadata: m.metadata,
  status: m.status, supersededBy: m.supersededBy, expiresAt: iso(m.expiresAt), deletedAt: iso(m.deletedAt),
  lastAccessedAt: iso(m.lastAccessedAt), accessCount: m.accessCount, createdAt: iso(m.createdAt), updatedAt: iso(m.updatedAt),
});
