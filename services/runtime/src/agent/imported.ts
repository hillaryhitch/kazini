/**
 * Imported agents (ARCHITECTURE §27): the work is forwarded to an agent that runs elsewhere.
 * It is UNTRUSTED. It still runs through the normal run pipeline: budget, approvals, the trail and
 * metering (active seconds at the hire's rate). Its credential comes from the vault and is bound to
 * its host by the connector; its reply is screened (secrets, personal data, instruction-like text)
 * before anyone sees it. Org memory is only sent if the template grants "memory".
 */
import { findSecret, looksLikeInstructions, redactPii, redactSecretsInTranscript } from "@kazini/shared";
import type { RunContext } from "../clients/api.js";
import type { Deps } from "../deps.js";
import type { RunEvents } from "../events.js";
import { formatMemoryBlock, retrieveForTask } from "../memory/retrieval.js";
import { resolveMemoryScope } from "../memory/session.js";
import { createTrail, q } from "../trail.js";
import { errorMessage, nowIso } from "../util.js";
import { finalizeOutcome, initialBudget } from "./executor.js";
import { freshState, type LoopOutcome } from "./loop.js";

type Trail = ReturnType<typeof createTrail>;
const MAX_REPLY = 100_000;

export interface Screened { text: string; redactions: number; secretRedacted: boolean; injectionSuspected: boolean }

/** What comes back from an untrusted agent: strip credentials and personal data, flag instruction-like text. */
export function screenImportedOutput(raw: string, allowPersonalData: boolean): Screened {
  let text = raw.slice(0, MAX_REPLY);
  const secretBefore = findSecret(text) !== null;
  const a = redactSecretsInTranscript(text);
  const b = redactPii(a.content, allowPersonalData);
  text = b.content;
  const pii = Object.values(b.redactions).reduce((x, y) => x + y, 0);
  return { text, redactions: a.redactions + pii, secretRedacted: secretBefore || a.redactions > 0, injectionSuspected: looksLikeInstructions(raw) };
}

/**
 * Screen a JSON deliverable string by string, so the result is still valid JSON. (Screening the serialized text as a whole
 * does not work: minified JSON is one long token and trips the high-entropy secret heuristic.) Returns null if it is not JSON.
 */
export function screenJsonOutput(raw: string, allowPersonalData: boolean): Screened | null {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  let redactions = 0, secretRedacted = false, injectionSuspected = false;
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") { const r = screenImportedOutput(v, allowPersonalData); redactions += r.redactions; secretRedacted ||= r.secretRedacted; injectionSuspected ||= r.injectionSuspected; return r.text; }
    if (depth > 40) return null;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x, depth + 1)]));
    return v;
  };
  const out = walk(value, 0);
  return { text: JSON.stringify(out), redactions, secretRedacted, injectionSuspected };
}

export async function executeImportedRun(
  deps: Deps,
  ctx: RunContext,
  job: { orgId: string; runId: string; hireId: string; taskId?: string | null; resume?: boolean },
  trail: Trail,
  events: RunEvents,
): Promise<{ status: string }> {
  const hire = ctx.hire!;
  const imp = hire.imported!;
  const run = ctx.run;
  const log = deps.log.child({ runId: job.runId, imported: imp.type });
  const taskId = ctx.task?.id ?? job.taskId;
  const divisionId = ctx.task?.divisionId ?? ctx.division?.id ?? null;
  const runInput = (run.input && typeof run.input === "object" ? run.input : {}) as Record<string, unknown>;
  const { prompt: inputPrompt, title: _t, taskId: _tid, ...restInput } = runInput;
  const title = ctx.task?.title || (typeof runInput.title === "string" ? runInput.title : "") || "Task";
  const description = ctx.task?.description || (typeof inputPrompt === "string" ? inputPrompt : "");
  const label = `'${q(title, 120)}'`;
  const done = async (outcome: LoopOutcome, extraOutput?: Record<string, unknown>) => {
    events.emit(outcome.kind === "failed" ? "error" : "message", outcome.kind === "failed" ? { message: outcome.error } : { role: "assistant", preview: outcome.kind === "finished" ? outcome.result.slice(0, 2048) : "" });
    await events.flush();
    await finalizeOutcome(deps, { runId: job.runId, taskId, outcome, trail, label, extraOutput });
    deps.metrics.inc(`agent_runs_${outcome.kind}`);
    return { status: outcome.kind };
  };
  const pending = (run.output as { importedPending?: { approvalId: string } } | null | undefined)?.importedPending;
  const resuming = Boolean(job.resume && pending);
  try {
    if (!resuming) {
      await deps.api.patchRun(job.runId, { status: "running", startedAt: nowIso() });
      if (taskId) await deps.api.patchTask(taskId, { status: "in_progress" }).catch(() => undefined);
      trail.record("run.started", `${hire.displayName} (imported ${imp.type} agent) started task '${q(title, 120)}'`, {
        status: "running", kind: "agent", taskId: taskId ?? null, parentRunId: run.parentRunId ?? null, divisionId, inputSummary: q(description || title, 300),
      }, { title, description, input: restInput });
      trail.record("context.built", `Imported agent: ${imp.type}. Sends the task only${imp.dataAccess.includes("memory") ? " plus retrieved memory" : ""}; output is screened.`, {
        imported: true, sourceType: imp.type, connector: imp.connector, risk: imp.risk, dataAccess: imp.dataAccess, memoryGranted: imp.dataAccess.includes("memory"),
        credentialId: imp.credentialId ?? null, templateId: hire.templateId ?? null, templateVersion: (hire as { templateVersion?: unknown }).templateVersion ?? null,
        budgetRemainingKes: Number.isFinite(initialBudget(hire, ctx)) ? initialBudget(hire, ctx) : null, autoApprove: hire.autoApprove, trust: "untrusted",
      });
    }

    // Human approval before anything leaves the platform (high-risk imported agents, unless the hire is auto-approved).
    if (imp.risk === "high" && !hire.autoApprove) {
      if (!pending) {
        const action = { connector: imp.connector, action: "invoke", input: { task: q(`${title}\n${description}`, 1000), source: imp.type } };
        const { approvalId } = await deps.api.createApproval({ orgId: job.orgId, runId: job.runId, hireId: hire.id, action, reason: `${hire.displayName} is an imported ${imp.type} agent marked high risk: approve sending it this task.` });
        events.emit("approval_requested", { approvalId, kind: "tool", connector: imp.connector, action: "invoke", reason: "Imported agent, high risk" });
        trail.record("approval.requested", `${hire.displayName} asked for approval to call the imported ${imp.type} agent (high risk)`, { approvalId, kind: "tool", connector: imp.connector, action: "invoke", risk: "high" }, { input: action.input });
        await deps.api.patchRun(job.runId, { status: "waiting_approval", output: { importedPending: { approvalId }, ...trail.outputFlag() } });
        if (taskId) await deps.api.patchTask(taskId, { status: "waiting_approval" }).catch(() => undefined);
        await trail.flush();
        return { status: "paused" };
      }
      const approval = await deps.api.getApproval(pending.approvalId);
      if (approval.status === "pending") return { status: "paused" };
      events.emit("approval_resolved", { approvalId: pending.approvalId, status: approval.status, kind: "tool" });
      if (approval.status !== "approved") {
        trail.record("policy.denied", `Did not call the imported agent: a human ${approval.status === "expired" ? "did not approve it in time" : "rejected the action"}`, { reason: "approval_rejected", approvalId: pending.approvalId, status: approval.status, connector: imp.connector, action: "invoke" }, undefined, "system");
        return done({ kind: "failed", error: `A human ${approval.status === "expired" ? "did not approve this in time" : "rejected this action"}.` });
      }
    }

    if (initialBudget(hire, ctx) <= 0) {
      trail.record("policy.denied", "Budget exhausted before the imported agent was called", { reason: "budget_exhausted", source: "runtime" }, undefined, "system");
      return done({ kind: "budget_exhausted", state: freshState("", description || title) });
    }

    // What the external agent is given: the task, plus memory only if the template grants it.
    const context: Record<string, unknown> = { title, ...(Object.keys(restInput).length ? { input: restInput } : {}), ...(divisionId && ctx.division?.goal ? { divisionGoal: ctx.division.goal } : {}) };
    if (imp.dataAccess.includes("memory")) {
      const scope = resolveMemoryScope(ctx, { orgId: job.orgId, runId: job.runId, hireId: hire.id, divisionId });
      const hits = await retrieveForTask(deps, scope, `${title}\n${description}`, events);
      if (hits.length) context.memory = formatMemoryBlock(hits);
    }
    let credential;
    if (imp.credentialId) {
      try {
        credential = await deps.api.getCredential(imp.credentialId, job.orgId, imp.connector, job.runId);
      } catch (err) {
        trail.record("tool.result", `${imp.connector}.invoke not run: its credential is unavailable`, { connector: imp.connector, action: "invoke", ok: false, error: "credential unavailable", credentialId: imp.credentialId });
        return done({ kind: "failed", error: `Credential for the imported agent is unavailable: ${errorMessage(err)}` });
      }
    }
    const input = { ...imp.config, task: description ? `${title}\n\n${description}` : title, context };
    trail.record("tool.call", `Called ${imp.connector}.invoke (imported ${imp.type} agent)`, { tool: imp.connector, connector: imp.connector, action: "invoke", risk: "low", requiresApproval: false, credentialId: imp.credentialId ?? null, host: String((imp.config.url ?? imp.config.baseUrl ?? imp.config.cardUrl ?? "") as string).replace(/^https?:\/\//, "").split(/[/?#]/)[0] || null }, { input });
    events.emit("tool_call", { toolCallId: job.runId, tool: imp.connector, connector: imp.connector, action: "invoke", risk: "low" });
    const started = performance.now();
    const res = await deps.connectors.execute({ connector: imp.connector, action: "invoke", input, ...(credential ? { credential } : {}), orgId: job.orgId, runId: job.runId }, { timeoutMs: 120_000 });
    // At least one second per call, so a very fast agent is never free.
    const activeSeconds = Math.max(1, (performance.now() - started) / 1000);
    // Metered like any other work: active seconds at the hire's hourly rate (no model tokens are involved).
    await deps.api.reportUsage({ orgId: job.orgId, runId: job.runId, hireId: hire.id, ...(divisionId ? { divisionId } : {}), model: `imported:${imp.type}`, inputTokens: 0, outputTokens: 0, activeSeconds }).catch((e) => log.warn({ err: errorMessage(e) }, "usage report failed"));
    const durationMs = Math.round(performance.now() - started);
    if (!res.ok) {
      trail.record("tool.result", `${imp.connector}.invoke failed: ${q(res.error ?? "failed", 200)}`, { connector: imp.connector, action: "invoke", ok: false, durationMs, error: (res.error ?? "failed").slice(0, 500) }, { error: res.error ?? null });
      if (res.code === "blocked") trail.record("policy.denied", `Connector blocked the imported agent call: ${q(res.error ?? "destination not allowed", 200)}`, { reason: "ssrf_blocked", connector: imp.connector, action: "invoke" }, undefined, "system");
      if (res.code === "credential_mismatch") trail.record("policy.denied", "Connector refused the credential for the imported agent", { reason: "credential_mismatch", connector: imp.connector, action: "invoke" }, undefined, "system");
      return done({ kind: "failed", error: `The imported agent could not be reached: ${q(res.error ?? "failed", 300)}` });
    }
    const raw = String((res.output as { text?: unknown } | undefined)?.text ?? "");
    const allowPii = Boolean((ctx.memory?.policy as { allowPersonalData?: boolean } | undefined)?.allowPersonalData);
    const screened = screenImportedOutput(raw, allowPii);
    trail.record("tool.result", `${imp.connector}.invoke succeeded in ${durationMs}ms${screened.redactions ? ` (${screened.redactions} item${screened.redactions === 1 ? "" : "s"} redacted)` : ""}`, {
      connector: imp.connector, action: "invoke", ok: true, durationMs, untrusted: true, screened: { redactions: screened.redactions, secretRedacted: screened.secretRedacted, injectionSuspected: screened.injectionSuspected },
    }, { output: { text: q(raw, 4000) } });
    if (screened.injectionSuspected) {
      trail.record("decision", "The imported agent's reply contains instruction-like text; it is treated as data only", { untrusted: true, injectionSuspected: true });
    }
    if (!screened.text.trim()) return done({ kind: "failed", error: "The imported agent returned an empty reply." });
    const summary = screened.text.replace(/\s+/g, " ").slice(0, 300);
    return done({ kind: "finished", result: screened.text, summary }, { imported: true, untrusted: true, screening: { redactions: screened.redactions, injectionSuspected: screened.injectionSuspected } });
  } catch (err) {
    log.error({ err: errorMessage(err) }, "imported agent run crashed");
    try {
      return await done({ kind: "failed", error: `Runtime error: ${errorMessage(err)}` });
    } catch {
      throw err;
    }
  }
}
