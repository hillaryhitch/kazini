import { and, desc, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { divisions, hires, runEvents, runs, tasks, workflows, workflowVersions, type RunKindT } from "../db/schema.js";
import type { Enqueuer } from "./queue.js";
import { AppError, conflict, notFound } from "./errors.js";

export const TERMINAL_RUN = new Set(["succeeded", "failed", "cancelled", "budget_exhausted"]);

export function remainingKes(cap: number, spent: number): number {
  return Math.max(0, Math.round((Number(cap) - Number(spent)) * 100) / 100);
}

/** Append events with server-assigned, gap-free sequence numbers. */
export async function appendRunEvents(tx: Tx, orgId: string, runId: string, events: Array<{ type: string; data: Record<string, unknown> }>) {
  const n = events.length;
  const [r] = await tx.update(runs).set({ eventSeq: sql`${runs.eventSeq} + ${n}` })
    .where(and(eq(runs.orgId, orgId), eq(runs.id, runId))).returning({ seq: runs.eventSeq });
  if (!r) throw notFound("Run");
  const first = r.seq - n + 1;
  await tx.insert(runEvents).values(events.map((e, i) => ({ orgId, runId, seq: first + i, type: e.type, data: e.data })));
  return { firstSeq: first, lastSeq: r.seq };
}

export interface PendingJob { kind: RunKindT; data: Record<string, unknown> }

/** Enqueue after commit: callers collect PendingJobs inside the tx and dispatch once it has committed. */
export async function dispatch(enqueuer: Enqueuer, job: PendingJob): Promise<string> {
  if (job.kind === "agent") return enqueuer.agentTask(job.data as never);
  if (job.kind === "division") return enqueuer.divisionRun(job.data as never);
  return enqueuer.workflowRun(job.data as never);
}

export interface CreateRunParams {
  orgId: string;
  kind: RunKindT;
  refId: string;
  input?: Record<string, unknown>;
  parentRunId?: string | null;
  triggeredBy?: string | null;
  taskTitle?: string;
  taskDescription?: string;
  /** Existing task (division-run lead task etc.). */
  taskId?: string | null;
  createdByHireId?: string | null;
}

/**
 * Create a queued run (and its task for agent/division runs) and return the job to enqueue.
 * Validates that the referenced hire/division/workflow belongs to the org and is runnable.
 */
export async function createRun(tx: Tx, p: CreateRunParams): Promise<{ runId: string; taskId: string | null; job: PendingJob }> {
  const input = p.input ?? {};
  let parent: { triggeredBy: string | null } | undefined;
  if (p.parentRunId) {
    [parent] = await tx.select({ triggeredBy: runs.triggeredBy }).from(runs)
      .where(and(eq(runs.orgId, p.orgId), eq(runs.id, p.parentRunId))).limit(1);
    if (!parent) throw notFound("Parent run");
  }
  const triggeredBy = p.triggeredBy ?? parent?.triggeredBy ?? null;

  if (p.kind === "agent") {
    const [h] = await tx.select().from(hires).where(and(eq(hires.orgId, p.orgId), eq(hires.id, p.refId))).limit(1);
    if (!h) throw notFound("Hire");
    if (h.status !== "active") throw conflict(`Hire is ${h.status}`, "hire_not_active");
    if (remainingKes(h.budgetCapKes, h.spentKes) <= 0) throw conflict("Hire budget exhausted", "budget_exhausted");
    let taskId = p.taskId ?? null;
    if (taskId) {
      const [t] = await tx.select({ id: tasks.id, hireId: tasks.hireId }).from(tasks).where(and(eq(tasks.orgId, p.orgId), eq(tasks.id, taskId))).limit(1);
      if (!t) throw notFound("Task");
      if (t.hireId && t.hireId !== h.id) throw new AppError(400, "bad_request", "Task is assigned to a different hire");
      if (!t.hireId) await tx.update(tasks).set({ hireId: h.id }).where(and(eq(tasks.orgId, p.orgId), eq(tasks.id, taskId)));
    } else {
      const [t] = await tx.insert(tasks).values({
        orgId: p.orgId, hireId: h.id, divisionId: h.divisionId, title: (p.taskTitle ?? "Task").slice(0, 200),
        description: p.taskDescription ?? (typeof input.prompt === "string" ? input.prompt : ""),
        createdByUserId: triggeredBy, createdByHireId: p.createdByHireId ?? null,
      }).returning({ id: tasks.id });
      taskId = t!.id;
    }
    const [r] = await tx.insert(runs).values({
      orgId: p.orgId, kind: "agent", refId: h.id, taskId, parentRunId: p.parentRunId ?? null, input, triggeredBy,
    }).returning({ id: runs.id });
    return { runId: r!.id, taskId, job: { kind: "agent", data: { orgId: p.orgId, runId: r!.id, hireId: h.id, taskId } } };
  }

  if (p.kind === "division") {
    const [d] = await tx.select().from(divisions).where(and(eq(divisions.orgId, p.orgId), eq(divisions.id, p.refId))).limit(1);
    if (!d) throw notFound("Division");
    if (d.status !== "active") throw conflict(`Division is ${d.status}`, "division_not_active");
    if (remainingKes(d.budgetCapKes, d.spentKes) <= 0) throw conflict("Division budget exhausted", "budget_exhausted");
    const goal = typeof input.goal === "string" && input.goal.trim() ? input.goal : d.goal;
    const [t] = await tx.insert(tasks).values({
      orgId: p.orgId, divisionId: d.id, hireId: d.leadHireId, title: (p.taskTitle ?? goal).slice(0, 200), description: goal,
      createdByUserId: triggeredBy, createdByHireId: p.createdByHireId ?? null,
    }).returning({ id: tasks.id });
    const [r] = await tx.insert(runs).values({
      orgId: p.orgId, kind: "division", refId: d.id, taskId: t!.id, parentRunId: p.parentRunId ?? null,
      input: { ...input, goal }, triggeredBy,
    }).returning({ id: runs.id });
    return { runId: r!.id, taskId: t!.id, job: { kind: "division", data: { orgId: p.orgId, runId: r!.id, divisionId: d.id, goal } } };
  }

  const [w] = await tx.select().from(workflows).where(and(eq(workflows.orgId, p.orgId), eq(workflows.id, p.refId))).limit(1);
  if (!w) throw notFound("Workflow");
  if (w.version < 1) throw conflict("Publish the workflow before running it", "workflow_not_published");
  if (w.status === "archived") throw conflict("Workflow is archived", "workflow_archived");
  const [r] = await tx.insert(runs).values({
    orgId: p.orgId, kind: "workflow", refId: w.id, parentRunId: p.parentRunId ?? null, workflowVersion: w.version, input, triggeredBy,
  }).returning({ id: runs.id });
  return { runId: r!.id, taskId: null, job: { kind: "workflow", data: { orgId: p.orgId, runId: r!.id, workflowId: w.id, version: w.version, input } } };
}

/** Build the resume job for a run that was waiting on an approval. */
export async function resumeJobFor(tx: Tx, orgId: string, runId: string): Promise<PendingJob | null> {
  const [r] = await tx.select().from(runs).where(and(eq(runs.orgId, orgId), eq(runs.id, runId))).limit(1);
  if (!r || TERMINAL_RUN.has(r.status)) return null;
  if (r.kind === "agent") {
    if (!r.taskId) throw new AppError(500, "internal_error", "Agent run without task");
    return { kind: "agent", data: { orgId, runId, hireId: r.refId, taskId: r.taskId, resume: true } };
  }
  if (r.kind === "workflow") {
    return { kind: "workflow", data: { orgId, runId, workflowId: r.refId, version: r.workflowVersion ?? 1, input: r.input ?? {}, resume: true } };
  }
  return { kind: "division", data: { orgId, runId, divisionId: r.refId, goal: String((r.input as { goal?: string }).goal ?? ""), resume: true } };
}

export async function latestVersionGraph(tx: Tx, orgId: string, workflowId: string, version: number) {
  const [v] = await tx.select().from(workflowVersions)
    .where(and(eq(workflowVersions.orgId, orgId), eq(workflowVersions.workflowId, workflowId), eq(workflowVersions.version, version)))
    .orderBy(desc(workflowVersions.version)).limit(1);
  return v ?? null;
}

/**
 * Enqueue a committed run. If Redis is down the run is marked failed (never left "queued" forever)
 * and the caller gets a clean 503.
 */
export async function enqueueOrFail(
  database: { withOrg<T>(orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T> }, enqueuer: Enqueuer, orgId: string, runId: string, job: PendingJob,
): Promise<string> {
  try {
    return await dispatch(enqueuer, job);
  } catch {
    await database.withOrg(orgId, (tx) => tx.update(runs).set({ status: "failed", error: "Could not enqueue run (queue unavailable)", finishedAt: new Date() })
      .where(and(eq(runs.orgId, orgId), eq(runs.id, runId))));
    throw new AppError(503, "queue_unavailable", "Job queue is unavailable; please retry");
  }
}
