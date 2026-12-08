/**
 * Runs that work on a person's computer:
 *  - waits: a run that asked the person a question (open a folder, copy a file) is paused as waiting_approval holding an approval that points at
 *    the prompt ids. When every prompt is answered the approval resolves and the run resumes; a decline or a timeout resolves it as rejected or
 *    expired, so the run ends cleanly instead of retrying. Waiting costs nothing.
 *  - alerts: the hirer hears when such a run finishes, fails or needs input, including work that finished while the computer was offline.
 */
import type { FastifyInstance } from "fastify";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { agentTemplates, approvals, devicePrompts, devices, hires, runs, tasks, writeBackProposals } from "../db/schema.js";
import type { AppServices } from "./context.js";
import { appendRunEvents, enqueueOrFail, resumeJobFor, type PendingJob } from "./runs.js";
import { appendTrail } from "./trail.js";
import { hubOf } from "./device-hub.js";
import { notifyUser } from "./notify.js";

type Outcome = "approved" | "rejected" | "expired";

/** Resolve every desktop wait in this org whose questions have all been answered (or declined, or have timed out), and resume those runs. */
export async function resolveDesktopWaits(kz: AppServices, orgId: string): Promise<number> {
  const jobs: Array<{ runId: string; job: PendingJob }> = [];
  await kz.database.withOrg(orgId, async (tx) => {
    const waits = await tx.select().from(approvals).where(and(eq(approvals.orgId, orgId), eq(approvals.status, "pending"), sql`${approvals.action}->>'connector' = 'desktop'`));
    for (const ap of waits) {
      const ids = (((ap.action.input ?? {}) as { promptIds?: unknown }).promptIds ?? []) as string[];
      if (!Array.isArray(ids) || ids.length === 0) continue;
      const ps = await tx.select({ id: devicePrompts.id, status: devicePrompts.status, expiresAt: devicePrompts.expiresAt }).from(devicePrompts).where(and(eq(devicePrompts.orgId, orgId), inArray(devicePrompts.id, ids)));
      const now = Date.now();
      let outcome: Outcome | null = null;
      if (ps.some((p) => p.status === "rejected")) outcome = "rejected";
      else if (ps.some((p) => p.status === "expired" || (p.status === "pending" && p.expiresAt.getTime() <= now))) outcome = "expired";
      else if (ps.length === ids.length && ps.every((p) => p.status === "approved")) outcome = "approved";
      if (!outcome) continue;
      const comment = outcome === "approved" ? null : outcome === "rejected" ? "The person declined on their computer or in the app." : "The person did not answer in time.";
      const [row] = await tx.update(approvals).set({ status: outcome, decidedAt: new Date(), comment }).where(and(eq(approvals.id, ap.id), eq(approvals.status, "pending"))).returning();
      if (!row) continue;
      await appendRunEvents(tx, orgId, ap.runId, [{ type: "approval_resolved", data: { approvalId: ap.id, status: outcome, decidedBy: null, comment } }]);
      await appendTrail(tx, kz.vault, orgId, [{ runId: ap.runId, kind: "approval.decided", actor: "system", summary: `Desktop question ${outcome === "approved" ? "answered: approved" : outcome === "rejected" ? "declined" : "timed out"}; the run ${outcome === "approved" ? "resumes" : "will finish without it"}`, data: { approvalId: ap.id, decision: outcome, desktop: true } }]);
      const job = await resumeJobFor(tx, orgId, ap.runId);
      if (job) { await tx.update(runs).set({ status: "queued" }).where(and(eq(runs.orgId, orgId), eq(runs.id, ap.runId), eq(runs.status, "waiting_approval"))); jobs.push({ runId: ap.runId, job }); }
    }
  });
  for (const j of jobs) await enqueueOrFail(kz.database, kz.enqueuer, orgId, j.runId, j.job);
  return jobs.length;
}

/** Orgs with a desktop question open, for the scheduler's timeout sweep. */
export async function orgsWithDesktopWaits(kz: AppServices): Promise<string[]> {
  const rows = await kz.database.db.execute<{ org_id: string }>(sql`select org_id from kz_desktop_wait_orgs()`);
  return [...rows].map((r) => r.org_id);
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Called from the internal run update when a run's status changes. Only runs by hires that hold desktop tools alert. */
export async function alertRunStatus(app: FastifyInstance, tx: Tx, run: typeof runs.$inferSelect, from: string): Promise<void> {
  if (run.kind !== "agent" || run.status === from || !["succeeded", "failed", "waiting_approval"].includes(run.status)) return;
  const [hire] = await tx.select().from(hires).where(and(eq(hires.orgId, run.orgId), eq(hires.id, run.refId))).limit(1);
  if (!hire?.hiredBy) return;
  const [tpl] = await tx.select({ features: agentTemplates.features }).from(agentTemplates).where(eq(agentTemplates.id, hire.templateId)).limit(1);
  if (!(hire.toolGrants ?? []).some((g) => g.connector === "desktop") && !(tpl?.features ?? []).includes("desktop")) return;
  const [task] = run.taskId ? await tx.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, run.taskId)).limit(1) : [];
  const what = task?.title ? `"${clip(task.title, 80)}"` : "a task";
  const out = (run.output ?? {}) as { summary?: unknown; result?: unknown };
  const summary = typeof out.summary === "string" && out.summary ? out.summary : "";
  if (run.status === "waiting_approval") {
    const pend = await tx.select({ action: approvals.action }).from(approvals).where(and(eq(approvals.orgId, run.orgId), eq(approvals.runId, run.id), eq(approvals.status, "pending")));
    // Questions about the computer already send their own "permission needed" alert; this is for other approvals and questions.
    if (pend.length === 0 || pend.every((a) => a.action.connector === "desktop")) return;
    await notifyUser(app, tx, { orgId: run.orgId, userId: hire.hiredBy, event: "run_needs_input", title: `${hire.displayName} needs your input on ${what}`, body: "The run is paused until you decide.", link: `/runs/${run.id}` });
    return;
  }
  const devs = await tx.select().from(devices).where(and(eq(devices.orgId, run.orgId), eq(devices.hireId, hire.id), eq(devices.status, "active")));
  const offline = devs.length > 0 && devs.every((d) => !hubOf(app).online(d.id));
  const [q] = await tx.select({ n: sql<number>`count(*)::int` }).from(writeBackProposals).where(and(eq(writeBackProposals.orgId, run.orgId), eq(writeBackProposals.runId, run.id), inArray(writeBackProposals.status, ["pending", "approved"])));
  const notes = [
    q?.n ? `${q.n} proposed change${q.n === 1 ? "" : "s"} ${q.n === 1 ? "is" : "are"} waiting${offline ? " and will be applied after you approve them and your computer is back online" : " for your approval"}.` : "",
    offline ? "Your computer is offline, so the work used the copies on our server." : "",
  ].filter(Boolean).join(" ");
  if (run.status === "succeeded") {
    await notifyUser(app, tx, { orgId: run.orgId, userId: hire.hiredBy, event: "run_finished", title: `${hire.displayName} finished ${what}`, body: clip([summary, notes].filter(Boolean).join(" "), 500), link: `/runs/${run.id}` });
  } else {
    await notifyUser(app, tx, { orgId: run.orgId, userId: hire.hiredBy, event: "run_failed", title: `${hire.displayName} could not finish ${what}`, body: clip([run.error ? `Reason: ${run.error}` : "", notes].filter(Boolean).join(" "), 500), link: `/runs/${run.id}` });
  }
}
