/**
 * agent-task queue handler: one hired agent working one task (ARCHITECTURE.md §11, §14).
 */
import { AgentTaskJob, memoryConfigFromEnv } from "@kazini/shared";
import type { HireContext, RunContext } from "../clients/api.js";
import type { Deps } from "../deps.js";
import { RunEvents } from "../events.js";
import { extractAndWriteMemories } from "../memory/extraction.js";
import { formatMemoryBlock, memoryTools, retrieveForTask } from "../memory/retrieval.js";
import { resolveMemoryScope, SessionLog, type MemoryScopeInfo } from "../memory/session.js";
import { errorMessage, nowIso, TERMINAL_RUN_STATUSES } from "../util.js";
import { freshState, isAgentState, runAgentLoop, type AgentState, type ExtraTool, type LoopOutcome } from "./loop.js";
import { buildSystemPrompt, buildTaskMessage } from "./prompt.js";
import { builtinTools, splitBuiltinGrants } from "./builtin.js";
import { resolveGrantedTools, type GrantedTool } from "./tools.js";
import { createHash } from "node:crypto";
import { createTrail, q, type TrailRecorder } from "../trail.js";
import { executeImportedRun } from "./imported.js";
import { executeOpencodeRun } from "../opencode/runner.js";
import { executeHandsfreeRun } from "../handsfree/runner.js";

export interface PreparedAgent {
  state: AgentState;
  tools: GrantedTool[];
  extraTools: ExtraTool[];
  model: string;
  scope: MemoryScopeInfo;
  sessionLog: SessionLog;
  taskText: string;
}

export interface PrepareOptions {
  orgId: string;
  runId: string;
  hire: HireContext;
  divisionId?: string | null;
  title: string;
  description: string;
  input?: unknown;
  divisionNote?: string;
  extraSystem?: string;
  extraTools?: ExtraTool[];
  resumeState?: AgentState | null;
  events: RunEvents;
}

/** Resolve tools + memory, and (for a fresh run) build the prompt with the retrieved memory block. */
export async function prepareAgent(deps: Deps, ctx: RunContext, o: PrepareOptions): Promise<PreparedAgent> {
  const split = splitBuiltinGrants(o.hire.toolGrants);
  const { tools, missing } = await resolveGrantedTools(split.connectorGrants, deps.connectors);
  if (missing.length) {
    o.events.emit("log", { level: "warn", message: "Some granted tools are not in the connector catalog and were skipped", missing: missing.map((g) => `${g.connector}.${g.action}`) });
  }
  const scope = resolveMemoryScope(ctx, { orgId: o.orgId, runId: o.runId, hireId: o.hire.id, divisionId: o.divisionId });
  const sessionLog = new SessionLog(deps.api, scope, deps.log);
  const taskText = buildTaskMessage(o.title, o.description, o.input);
  let state = o.resumeState ?? null;
  const memTools = memoryTools(deps, scope, o.runId, o.events, () => !!state?.sawUntrusted);
  const extraTools = [...(o.extraTools ?? []), ...builtinTools(deps, { orgId: o.orgId, runId: o.runId, hireId: o.hire.id, events: o.events }, split.builtins, split.desktop), ...memTools];
  if (!state) {
    const hits = await retrieveForTask(deps, scope, `${o.title}\n${o.description}`, o.events);
    const toolSummaries = [
      ...tools.map((t) => `${t.name}: ${t.action.name || t.action.key} (${t.action.risk} risk)`),
      ...extraTools.map((t) => `${t.def.function.name}: ${t.def.function.description.split(".")[0]}`),
    ];
    const system = buildSystemPrompt({
      templatePrompt: o.hire.systemPrompt,
      displayName: o.hire.displayName,
      title: o.hire.title,
      orgName: ctx.org?.name,
      skills: o.hire.skills ?? [],
      toolSummaries,
      divisionNote: o.divisionNote,
      extraSystem: o.extraSystem,
    });
    state = freshState(system, taskText, hits.length ? formatMemoryBlock(hits) : undefined);
    for (const m of state.messages) sessionLog.append(m);
  }
  return { state, tools, extraTools, model: o.hire.model || deps.cfg.litellm.model, scope, sessionLog, taskText };
}

export function initialBudget(hire: HireContext, ctx: RunContext): number {
  const vals = [hire.budgetRemainingKes, ctx.division?.budgetRemainingKes].filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return vals.length ? Math.min(...vals) : Number.POSITIVE_INFINITY;
}

export function compactionConfig() {
  const m = memoryConfigFromEnv();
  return { atTokens: m.compactAtTokens, keepTurns: m.compactKeepTurns };
}

/** After a finished run: long-term memory extraction, metered against the same hire/division. */
export async function runExtraction(deps: Deps, a: PreparedAgent, o: { orgId: string; runId: string; hireId: string; divisionId?: string | null; result: string; isDivisionLead?: boolean; events: RunEvents }) {
  if (!a.scope.enabled) return;
  await extractAndWriteMemories(deps, {
    scope: a.scope,
    runId: o.runId,
    model: a.model,
    task: a.taskText,
    result: o.result,
    transcript: a.state.messages.slice(1),
    sawUntrusted: !!a.state.sawUntrusted,
    isDivisionLead: o.isDivisionLead,
    events: o.events,
    meter: async (inputTokens, outputTokens, latencyMs) => {
      await deps.api.reportUsage({
        orgId: o.orgId,
        runId: o.runId,
        hireId: o.hireId,
        ...(o.divisionId ? { divisionId: o.divisionId } : {}),
        model: a.model,
        inputTokens,
        outputTokens,
        activeSeconds: Math.round(latencyMs) / 1000,
      });
    },
  });
}

/** Trail context.built: what the model was given before its first call (hashes and names, prompt sealed). */
export function recordContextBuilt(trail: TrailRecorder | undefined, a: PreparedAgent, hire: HireContext, ctx: RunContext, budgetKes: number, extra: Record<string, unknown> = {}) {
  if (!trail) return;
  const system = a.state.messages[0]?.content ?? "";
  const h = hire as HireContext & { templateVersion?: unknown; templateId?: unknown; template?: { version?: unknown; id?: unknown } | null };
  const builtins = a.extraTools.map((t) => t.def.function.name).concat(["ask_human", "finish"]);
  trail.record("context.built", `Built context for ${hire.displayName}: ${a.tools.length} granted tool${a.tools.length === 1 ? "" : "s"} + ${builtins.length} built-ins, ${a.scope.namespaces.length} memory namespace${a.scope.namespaces.length === 1 ? "" : "s"}, budget ${Number.isFinite(budgetKes) ? `KES ${budgetKes.toFixed(2)}` : "unlimited"}, model ${a.model}`, {
    systemPromptSha256: createHash("sha256").update(typeof system === "string" ? system : "").digest("hex"),
    templateId: h.template?.id ?? h.templateId ?? null,
    templateVersion: h.template?.version ?? h.templateVersion ?? null,
    model: a.model,
    grantedTools: a.tools.map((t) => ({ tool: t.name, connector: t.grant.connector, action: t.grant.action, risk: t.action.risk, credentialId: t.grant.credentialId ?? null })),
    builtinTools: builtins,
    namespaces: a.scope.namespaces,
    memoryEnabled: a.scope.enabled,
    budgetRemainingKes: Number.isFinite(budgetKes) ? budgetKes : null,
    maxSteps: null,
    autoApprove: hire.autoApprove,
    ...extra,
  }, { systemPrompt: system, task: a.taskText, memoryBlock: a.state.messages.length > 2 ? a.state.messages[2]?.content ?? null : null });
}

/** Trail run.finished with totals for every terminal outcome (cancellation is recorded by the api and as policy.denied). */
export function recordRunFinished(trail: TrailRecorder | undefined, outcome: LoopOutcome, label: string) {
  if (!trail || outcome.kind === "paused" || outcome.kind === "cancelled") return;
  const totals = { ...trail.totals };
  if (outcome.kind === "finished") {
    trail.record("run.finished", `Finished ${label}: ${q(outcome.summary || outcome.result, 200)}`, { status: "succeeded", outputSummary: q(outcome.summary || outcome.result, 300), totals }, { result: outcome.result });
  } else if (outcome.kind === "budget_exhausted") {
    trail.record("run.finished", `Stopped ${label}: budget exhausted`, { status: "budget_exhausted", error: "Budget exhausted", totals });
  } else {
    trail.record("run.finished", `Failed ${label}: ${q(outcome.error, 200)}`, { status: "failed", error: outcome.error.slice(0, 2000), totals });
  }
}

/** Apply a loop outcome to the run and task records. */
export async function finalizeOutcome(deps: Deps, o: { runId: string; taskId?: string | null; outcome: LoopOutcome; extraOutput?: Record<string, unknown>; trail?: TrailRecorder; label?: string }) {
  const { api } = deps;
  const out = o.outcome;
  if (o.trail) {
    recordRunFinished(o.trail, out, o.label ?? "the task");
    await o.trail.flush({ final: true });
    if (o.trail.incomplete) o.extraOutput = { ...o.extraOutput, trailIncomplete: true };
  }
  const task = async (status: string, result?: unknown) => {
    if (!o.taskId) return;
    await api.patchTask(o.taskId, { status, ...(result !== undefined ? { result } : {}) }).catch((e) => deps.log.warn({ err: errorMessage(e) }, "task patch failed"));
  };
  switch (out.kind) {
    case "finished":
      await task("done", { result: out.result, summary: out.summary });
      await api.patchRun(o.runId, { status: "succeeded", output: { result: out.result, summary: out.summary, ...o.extraOutput }, error: null, finishedAt: nowIso() });
      break;
    case "budget_exhausted":
      await task("failed", { error: "budget_exhausted" });
      await api.patchRun(o.runId, { status: "budget_exhausted", error: "Budget exhausted", output: { state: out.state, ...o.extraOutput }, finishedAt: nowIso() });
      break;
    case "failed":
      await task("failed", { error: out.error });
      await api.patchRun(o.runId, { status: "failed", error: out.error, ...(out.state ? { output: { state: out.state, ...o.extraOutput } } : o.extraOutput ? { output: { ...o.extraOutput } } : {}), finishedAt: nowIso() });
      break;
    case "cancelled":
      await task("cancelled");
      break;
    case "paused":
      break;
  }
}

export async function executeAgentTask(deps: Deps, rawJob: unknown): Promise<{ status: string }> {
  const job = AgentTaskJob.parse(rawJob);
  const log = deps.log.child({ queue: "agent-task", runId: job.runId });
  const ctx = await deps.api.getRunContext(job.runId);
  const run = ctx.run;
  if (TERMINAL_RUN_STATUSES.has(run.status)) {
    log.info({ status: run.status }, "run already finished; skipping duplicate job");
    return { status: run.status };
  }
  if (run.status === "waiting_approval" && !job.resume) {
    log.info("run is waiting for approval; ignoring non-resume delivery");
    return { status: run.status };
  }
  const trail = createTrail(deps, job.orgId, job.runId, log);
  const events = new RunEvents(deps.api, job.runId, log, trail);
  const taskId = ctx.task?.id ?? job.taskId;
  const fail = async (error: string) => {
    events.emit("error", { message: error });
    await events.flush();
    await finalizeOutcome(deps, { runId: job.runId, taskId, outcome: { kind: "failed", error }, trail, label: "the task" });
    return { status: "failed" };
  };
  const hire = ctx.hire;
  if (!hire) return fail("Run context has no hire");
  if (hire.id !== job.hireId) return fail("Job hireId does not match the run's hire");
  if (hire.status !== "active") return fail(`Hire is ${hire.status}; it cannot work on tasks`);

  // Connect-after-hire gate: no model call, no tools, until every required connection is satisfied for the requesting user.
  const missing = ctx.connections?.missing ?? [];
  if (missing.length) {
    const names = missing.map((m) => m.split("|").join(" or ")).join(", ");
    const msg = `Needs setup: connect ${names} before ${hire.displayName} can work on this.`;
    trail.record("run.blocked", `${hire.displayName} refused to start: ${names} not connected`, { reason: "connections_missing", missing, required: ctx.connections?.required ?? [] });
    return fail(msg);
  }

  // Imported (external, untrusted) agents have their own execution path: no model loop, no tools of ours.
  if (hire.imported) return executeImportedRun(deps, ctx, job, trail, events);

  // Execution harness (ARCHITECTURE 33): OpenCode runs the work in an isolated workspace; memory, connections,
  // approvals, billing and the trail stay with Kazini. When the harness is switched off the native loop does the work.
  if (hire.harness === "opencode") {
    if (deps.cfg.opencode.enabled) return executeOpencodeRun(deps, ctx, job, trail, events);
    if (!(run.output as { state?: unknown } | null | undefined)?.state) trail.record("decision", "The OpenCode harness is disabled (OPENCODE_ENABLED=0); this agent runs on the native loop", { harness: "native", fallback: true }, undefined, "system");
  }

  if (hire.harness === "handsfree") {
    if (deps.cfg.handsfree.enabled) return executeHandsfreeRun(deps, ctx, job, trail, events);
    // HANDSFREE_ENABLED=0 falls back to OpenCode (the default harness), then to the native loop if that is off too.
    if (!(run.output as { handsfree?: unknown } | null | undefined)?.handsfree) trail.record("decision", "The Handsfree harness is disabled (HANDSFREE_ENABLED=0); this agent runs on OpenCode", { harness: "opencode", fallback: true, from: "handsfree" }, undefined, "system");
    if (deps.cfg.opencode.enabled) return executeOpencodeRun(deps, ctx, job, trail, events);
    if (!(run.output as { state?: unknown } | null | undefined)?.state) trail.record("decision", "The OpenCode harness is disabled (OPENCODE_ENABLED=0); this agent runs on the native loop", { harness: "native", fallback: true }, undefined, "system");
  }

  const saved = (run.output as { state?: unknown } | null | undefined)?.state;
  const resumeState = isAgentState(saved) && (job.resume || run.status === "running") ? saved : null;
  if (job.resume && !resumeState) return fail("Resume requested but no saved conversation state was found");

  const divisionId = ctx.task?.divisionId ?? ctx.division?.id ?? null;
  try {
    if (!resumeState) {
      await deps.api.patchRun(job.runId, { status: "running", startedAt: nowIso() });
      if (taskId) await deps.api.patchTask(taskId, { status: "in_progress" }).catch(() => undefined);
    }
    const runInput = (run.input && typeof run.input === "object" ? run.input : {}) as Record<string, unknown>;
    const { prompt: inputPrompt, title: _t, taskId: _tid, ...restInput } = runInput;
    const title = ctx.task?.title || (typeof runInput.title === "string" ? runInput.title : "") || "Task";
    const description = ctx.task?.description || (typeof inputPrompt === "string" ? inputPrompt : "");
    if (!resumeState) {
      trail.record("run.started", `${hire.displayName} started task '${q(title, 120)}'`, {
        status: "running", kind: "agent", taskId: taskId ?? null, parentRunId: run.parentRunId ?? null, divisionId, inputSummary: q(description || title, 300),
      }, { title, description, input: restInput });
    }
    const prepared = await prepareAgent(deps, ctx, {
      orgId: job.orgId,
      runId: job.runId,
      hire,
      divisionId,
      title,
      description,
      input: restInput,
      divisionNote: divisionId ? `You are a member of the division "${ctx.division?.name ?? "team"}". Your result goes to the division lead.` : undefined,
      resumeState,
      events,
    });
    if (!resumeState) recordContextBuilt(trail, prepared, hire, ctx, initialBudget(hire, ctx), { maxSteps: deps.cfg.agentMaxSteps });
    const outcome = await runAgentLoop(deps, {
      orgId: job.orgId,
      runId: job.runId,
      taskId,
      hire,
      divisionId,
      model: prepared.model,
      tools: prepared.tools,
      extraTools: prepared.extraTools,
      initialState: prepared.state,
      initialBudgetKes: initialBudget(hire, ctx),
      events,
      sessionLog: prepared.sessionLog,
      compaction: compactionConfig(),
    });
    if (outcome.kind === "finished") {
      await runExtraction(deps, prepared, { orgId: job.orgId, runId: job.runId, hireId: hire.id, divisionId, result: outcome.result, events });
    }
    await prepared.sessionLog.flush();
    await events.flush();
    await finalizeOutcome(deps, { runId: job.runId, taskId, outcome, trail, label: `'${q(title, 120)}'` });
    deps.metrics.inc(`agent_runs_${outcome.kind}`);
    return { status: outcome.kind };
  } catch (err) {
    log.error({ err: errorMessage(err) }, "agent run crashed");
    try {
      return await fail(`Runtime error: ${errorMessage(err)}`);
    } catch {
      throw err; // api unreachable: let BullMQ retry; the status check makes the retry safe
    }
  }
}
