/**
 * The agent tool loop (ARCHITECTURE.md §11), shared by single-agent tasks and division leads.
 *
 * Pausing: when a high-risk action (or ask_human) needs a human, the loop creates an approval,
 * persists its whole conversation in run.output.state, sets the run to waiting_approval and returns.
 * The api re-enqueues the job with resume=true when the approval is decided.
 */
import type { HireContext } from "../clients/api.js";
import type { Deps } from "../deps.js";
import type { RunEvents } from "../events.js";
import type { ChatMessage, ChatResponse, ToolCall, ToolChoice, ToolDef } from "../llm/types.js";
import { errorMessage, mapLimit, preview, safeStringify, truncateBytes } from "../util.js";
import { runtimeToolMessage, toolMessage, wrapUntrusted } from "./prompt.js";
import { ASK_HUMAN_TOOL, FINISH_TOOL, type GrantedTool } from "./tools.js";
import { compactionSystemPrompt, countTokens, planCompaction, renderTranscript, summaryMessage } from "../memory/compaction.js";
import type { SessionLog } from "../memory/session.js";
import { tokenCostUsd } from "@kazini/shared";
import { q, type TrailTotals } from "../trail.js";

export interface PendingApproval {
  approvalId: string;
  toolCall: ToolCall;
  kind: "tool" | "ask_human" | "desktop";
}

export interface AgentState {
  v: 1;
  messages: ChatMessage[];
  step: number;
  pending?: PendingApproval;
  /** Tool calls from the last assistant message that have not been answered yet. */
  queue: ToolCall[];
  /** Extra state owned by tool extensions (e.g. division delegations). */
  extra: Record<string, unknown>;
  /** Number of leading pinned messages (system, task, memory block) never compacted. */
  head?: number;
  /** How many compactions happened so far. */
  compactions?: number;
  /** True once untrusted content (tool/connector/other-agent output) entered the conversation. */
  sawUntrusted?: boolean;
  /** Running totals for the trail's run.finished entry (survive pause/resume). */
  trailTotals?: TrailTotals;
}

export interface ExtraToolContext {
  call: ToolCall;
  state: AgentState;
  checkpoint: () => Promise<void>;
  signal?: AbortSignal;
}

export interface ExtraTool {
  def: ToolDef;
  /** Parallel tools from the same assistant turn run concurrently (bounded by `parallelism`). */
  parallel?: boolean;
  /** Return value is given to the model; set `untrusted` to wrap it. */
  run(args: Record<string, unknown>, ctx: ExtraToolContext): Promise<{ output: unknown; untrusted?: boolean }>;
  /** Human-readable next step for the trail's decision entry, e.g. "delegate 'Size the market' to Market Analyst". */
  describe?(args: Record<string, unknown>): string;
  /** The tool writes its own trail entries (e.g. delegation.*), so no generic tool.call/tool.result. */
  ownTrail?: boolean;
}

export type LoopOutcome =
  | { kind: "finished"; result: string; summary: string }
  | { kind: "paused"; approvalId: string }
  | { kind: "budget_exhausted"; state: AgentState }
  | { kind: "cancelled" }
  | { kind: "failed"; error: string; state?: AgentState };

export interface LoopParams {
  orgId: string;
  runId: string;
  taskId?: string | null;
  hire: HireContext;
  divisionId?: string | null;
  model: string;
  tools: GrantedTool[];
  extraTools?: ExtraTool[];
  parallelism?: number;
  initialState: AgentState;
  initialBudgetKes: number;
  /** Persist conversation after each assistant turn (crash recovery for expensive runs). */
  checkpointEachStep?: boolean;
  events: RunEvents;
  /** Short-term memory log (every turn is appended). */
  sessionLog?: SessionLog;
  /** Compaction thresholds (ARCHITECTURE §14.2). */
  compaction?: { atTokens: number; keepTurns: number };
}

export function freshState(system: string, user: string, memoryBlock?: string): AgentState {
  const messages: ChatMessage[] = [{ role: "system", content: system }, { role: "user", content: user }];
  if (memoryBlock) messages.push({ role: "user", content: memoryBlock });
  return { v: 1, messages, step: 0, queue: [], extra: {}, head: messages.length, compactions: 0, sawUntrusted: false };
}

export function isAgentState(v: unknown): v is AgentState {
  return !!v && typeof v === "object" && (v as AgentState).v === 1 && Array.isArray((v as AgentState).messages);
}

/** The api answers a desktop tool with status needs_approval and the prompt ids when the person must say yes first. */
function desktopWait(name: string, output: unknown): { promptIds: string[]; summary: string } | null {
  if (!name.startsWith("desktop__") || !output || typeof output !== "object") return null;
  const o = output as { status?: unknown; promptIds?: unknown; message?: unknown; error?: { message?: unknown } };
  if (o.status !== "needs_approval" || !Array.isArray(o.promptIds) || o.promptIds.length === 0) return null;
  const summary = typeof o.message === "string" ? o.message : typeof o.error?.message === "string" ? o.error.message : "Waiting for you to answer on the Devices page";
  return { promptIds: o.promptIds.map(String).slice(0, 10), summary: summary.slice(0, 400) };
}

class PauseSignal {
  constructor(readonly approvalId: string) {}
}
class FinishSignal {
  constructor(readonly result: string, readonly summary: string) {}
}

export async function runAgentLoop(deps: Deps, p: LoopParams): Promise<LoopOutcome> {
  const { api, cfg, llm, metrics, log } = deps;
  const state = p.initialState;
  const ev = p.events;
  const trail = ev.trail;
  const totals = trail ? trail.bindTotals(state.trailTotals ?? (state.trailTotals = { llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, activeSeconds: 0, toolCalls: 0 })) : undefined;
  const who = p.hire.displayName || "The agent";
  const costOf = (i: number, o: number) => Math.round(tokenCostUsd(i, o, cfg.pricing) * 1e6) / 1e6;
  const parseArgs = (call: ToolCall): Record<string, unknown> => {
    try {
      const v = call.function.arguments ? JSON.parse(call.function.arguments) : {};
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  };
  /** Trail: one entry per model call (full messages sealed) and one per reply. */
  const trailRequest = (purpose: string, messages: ChatMessage[], extra: Record<string, unknown> = {}) => {
    trail?.record("llm.request", `Asked ${p.model} ${purpose === "agent" ? `for step ${state.step + 1}` : `to ${purpose === "compaction" ? "summarise earlier context" : purpose}`} (${messages.length} messages, ~${countTokens(messages).toLocaleString("en-US")} tokens)`,
      { model: p.model, purpose, step: state.step, messageCount: messages.length, tokenEstimate: countTokens(messages), compactions: state.compactions ?? 0, ...extra }, { messages });
  };
  const trailResponse = (purpose: string, resp: ChatResponse) => {
    const calls = resp.message.tool_calls ?? [];
    const costUsd = costOf(resp.usage.inputTokens, resp.usage.outputTokens);
    if (totals) {
      totals.llmCalls += 1; totals.inputTokens += resp.usage.inputTokens; totals.outputTokens += resp.usage.outputTokens;
      totals.costUsd = Math.round((totals.costUsd + costUsd) * 1e6) / 1e6;
    }
    const what = calls.length ? `${calls.length} tool call${calls.length > 1 ? "s" : ""}: ${calls.slice(0, 4).map((c) => c.function.name).join(", ")}` : resp.message.content?.trim() ? "text answer" : "empty reply";
    trail?.record("llm.response", `${resp.model} replied in ${(resp.latencyMs / 1000).toFixed(1)}s (${resp.usage.inputTokens} in / ${resp.usage.outputTokens} out tokens) — ${what}`,
      { model: resp.model, purpose, step: state.step, finishReason: resp.finishReason ?? null, inputTokens: resp.usage.inputTokens, outputTokens: resp.usage.outputTokens, latencyMs: resp.latencyMs, costUsd, toolCalls: calls.map((c) => c.function.name) },
      { content: resp.message.content ?? null, toolCalls: calls.map((c) => ({ id: c.id, name: c.function.name, arguments: c.function.arguments })) });
  };
  const denied = (reason: string, summary: string, data: Record<string, unknown> = {}) => trail?.record("policy.denied", summary, { reason, ...data });
  /** Label of one chosen step for the decision entry. */
  const describeCall = (call: ToolCall): string => {
    const name = call.function.name;
    const args = parseArgs(call);
    if (name === "finish") return `finish with ${typeof args.summary === "string" && args.summary.trim() ? `'${q(args.summary, 120)}'` : "the final result"}`;
    if (name === "ask_human") return `ask a human: "${q(String(args.question ?? ""), 120)}"`;
    const ext = extra.get(name);
    if (ext) return ext.describe?.(args) ?? `use ${name}`;
    const tool = granted.get(name);
    if (tool) return `call ${tool.grant.connector}.${tool.grant.action}${tool.action.risk === "high" ? " (high risk)" : ""}`;
    return `call ${q(name, 64)} (not granted)`;
  };
  const decisionKind = (calls: ToolCall[]): string => {
    const names = calls.map((c) => c.function.name);
    for (const k of ["finish", "ask_human", "delegate", "review"]) if (names.includes(k)) return k;
    return "tool_call";
  };
  const extra = new Map((p.extraTools ?? []).map((t) => [t.def.function.name, t]));
  const granted = new Map(p.tools.map((t) => [t.name, t]));
  const toolDefs: ToolDef[] = [...p.tools.map((t) => t.def), ...(p.extraTools ?? []).map((t) => t.def), ASK_HUMAN_TOOL, FINISH_TOOL];
  let budget = p.initialBudgetKes;
  let lastMark = performance.now();
  const push = (m: ChatMessage) => {
    state.messages.push(m);
    if (m.role === "tool" && m.content.startsWith("<untrusted_tool_output")) state.sawUntrusted = true;
    p.sessionLog?.append(m);
  };

  const usage = async (inputTokens: number, outputTokens: number) => {
    const now = performance.now();
    const activeSeconds = Math.max(0, (now - lastMark) / 1000);
    lastMark = now;
    if (totals) totals.activeSeconds = Math.round((totals.activeSeconds + activeSeconds) * 1000) / 1000;
    const r = await api.reportUsage({
      orgId: p.orgId,
      runId: p.runId,
      ...(p.hire.id ? { hireId: p.hire.id } : {}),
      ...(p.divisionId ? { divisionId: p.divisionId } : {}),
      model: p.model,
      inputTokens,
      outputTokens,
      activeSeconds: Math.round(activeSeconds * 1000) / 1000,
    });
    budget = r.budgetRemainingKes;
  };
  /** Bill tool time accrued since the last LLM call (e.g. before pausing or at the end). */
  const flushActive = async () => {
    if ((performance.now() - lastMark) / 1000 >= 0.05) {
      try {
        await usage(0, 0);
      } catch (err) {
        log.warn({ runId: p.runId, err: errorMessage(err) }, "failed to report trailing active time");
      }
    }
  };
  const checkpoint = async () => {
    await api.patchRun(p.runId, { output: { state } });
  };

  const pause = async (call: ToolCall, kind: PendingApproval["kind"], action: { connector: string; action: string; input: unknown }, reason: string) => {
    const { approvalId } = await api.createApproval({ orgId: p.orgId, runId: p.runId, hireId: p.hire.id, action, reason });
    state.pending = { approvalId, toolCall: call, kind };
    metrics.inc("approvals_requested");
    ev.emit("approval_requested", { approvalId, kind, connector: action.connector, action: action.action, inputPreview: preview(action.input, 2048), reason });
    if (kind === "ask_human") {
      const question = String((action.input as { question?: unknown })?.question ?? "");
      trail?.record("ask.human", `${who} asked a human: "${q(question, 300)}"`, { approvalId, toolCallId: call.id, question: question.slice(0, 2000) });
      trail?.record("approval.requested", `${who} is waiting for a human answer`, { approvalId, kind, connector: action.connector, action: action.action, reason: reason.slice(0, 500) });
    } else {
      trail?.record("approval.requested", `${who} asked for approval to run ${action.connector}.${action.action} (high risk)`,
        { approvalId, kind, toolCallId: call.id, connector: action.connector, action: action.action, risk: "high", reason: reason.slice(0, 500) }, { input: action.input });
    }
    await flushActive();
    await trail?.flush({ final: true });
    await api.patchRun(p.runId, { status: "waiting_approval", output: { state, ...trail?.outputFlag() } });
    if (p.taskId) await api.patchTask(p.taskId, { status: "waiting_approval" }).catch((e) => log.warn({ err: errorMessage(e) }, "task patch failed"));
    throw new PauseSignal(approvalId);
  };

  const executeConnector = async (call: ToolCall, tool: GrantedTool, args: Record<string, unknown>): Promise<ChatMessage> => {
    const started = performance.now();
    let credential;
    // A grant without a pinned credential uses the requester's own connection, else the org-shared one.
    let credentialId = tool.grant.credentialId ?? null;
    if (!credentialId) credentialId = await api.resolveConnection(p.runId, p.orgId, tool.grant.connector).catch(() => null);
    if (credentialId) {
      try {
        credential = await api.getCredential(credentialId, p.orgId, tool.grant.connector, p.runId);
      } catch (err) {
        ev.emit("tool_result", { toolCallId: call.id, tool: tool.name, ok: false, error: "credential unavailable" });
        trail?.record("tool.result", `${tool.grant.connector}.${tool.grant.action} not run: its credential is unavailable`,
          { toolCallId: call.id, tool: tool.name, connector: tool.grant.connector, action: tool.grant.action, ok: false, error: "credential unavailable", credentialId, durationMs: Math.round(performance.now() - started) });
        return runtimeToolMessage(call, { ok: false, error: `Credential for ${tool.grant.connector} is unavailable: ${errorMessage(err)}` });
      }
    }
    metrics.inc("tool_calls");
    const res = await deps.connectors.execute({
      connector: tool.grant.connector,
      action: tool.grant.action,
      input: args,
      ...(credential ? { credential } : {}),
      orgId: p.orgId,
      runId: p.runId,
    });
    const durationMs = Math.round(performance.now() - started);
    if (!res.ok) metrics.inc("tool_errors");
    if (totals) totals.toolCalls += 1;
    const label = `${tool.grant.connector}.${tool.grant.action}`;
    trail?.record("tool.result", res.ok ? `${label} succeeded in ${durationMs}ms` : `${label} failed: ${q(res.error ?? "action failed", 200)}`,
      { toolCallId: call.id, tool: tool.name, connector: tool.grant.connector, action: tool.grant.action, ok: res.ok, durationMs, credentialId, ...(res.ok ? {} : { error: (res.error ?? "action failed").slice(0, 1000), errorCode: res.code ?? null }) },
      res.ok ? { output: res.output ?? null } : { error: res.error ?? null });
    if (!res.ok && res.code === "blocked") denied("ssrf_blocked", `Connector blocked ${label}: ${q(res.error ?? "destination not allowed", 200)}`, { connector: tool.grant.connector, action: tool.grant.action, toolCallId: call.id });
    if (!res.ok && res.code === "credential_mismatch") denied("credential_mismatch", `Connector refused the credential for ${label}`, { connector: tool.grant.connector, action: tool.grant.action, credentialId: tool.grant.credentialId ?? null });
    ev.emit("tool_result", {
      toolCallId: call.id,
      tool: tool.name,
      connector: tool.grant.connector,
      action: tool.grant.action,
      ok: res.ok,
      durationMs,
      preview: preview(res.ok ? res.output : { error: res.error }, 1024),
    });
    return toolMessage(call, wrapUntrusted(tool.name, res.ok ? { ok: true, output: res.output } : { ok: false, error: res.error ?? "action failed" }));
  };

  /** Handle one tool call; returns the tool message (or throws Pause/Finish). */
  const handleCall = async (call: ToolCall, precomputed?: Map<string, ChatMessage>): Promise<ChatMessage> => {
    const name = call.function.name;
    const pre = precomputed?.get(call.id);
    if (pre) return pre;
    let args: Record<string, unknown>;
    try {
      const parsed = call.function.arguments ? JSON.parse(call.function.arguments) : {};
      args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return runtimeToolMessage(call, { ok: false, error: "Invalid JSON arguments. Retry with valid JSON." });
    }
    if (name === "finish") {
      const result = typeof args.result === "string" ? args.result : safeStringify(args.result ?? "");
      const summary = typeof args.summary === "string" ? args.summary : result.split("\n").find((l) => l.trim())?.slice(0, 200) ?? "";
      throw new FinishSignal(result, summary);
    }
    if (name === "ask_human") {
      const question = String(args.question ?? "").slice(0, 2000);
      ev.emit("tool_call", { toolCallId: call.id, tool: "ask_human", inputPreview: preview(args, 2048) });
      return pause(call, "ask_human", { connector: "kazini", action: "ask_human", input: { question } }, question || "The agent needs input");
    }
    const ext = extra.get(name);
    if (ext) {
      ev.emit("tool_call", { toolCallId: call.id, tool: name, inputPreview: preview(args, 2048) });
      const t0 = performance.now();
      if (!ext.ownTrail) trail?.record("tool.call", `Called built-in tool ${name}`, { toolCallId: call.id, tool: name, builtin: true, risk: "low" }, { input: args });
      try {
        const { output, untrusted } = await ext.run(args, { call, state, checkpoint });
        // A question for the person at their computer: wait for the answer instead of retrying. Waiting costs nothing and the run resumes on approve.
        const wait = desktopWait(name, output);
        if (wait) {
          trail?.record("approval.requested", `${who} is waiting for the person to answer ${wait.promptIds.length} question${wait.promptIds.length === 1 ? "" : "s"} about their computer`, { toolCallId: call.id, tool: name, promptIds: wait.promptIds, desktop: true });
          return pause(call, "desktop", { connector: "desktop", action: name.slice("desktop__".length), input: { promptIds: wait.promptIds, summary: wait.summary } }, wait.summary);
        }
        const ok = !(output && typeof output === "object" && (output as { ok?: unknown }).ok === false);
        if (!ext.ownTrail) trail?.record("tool.result", `${name} ${ok ? "succeeded" : "returned an error"} in ${Math.round(performance.now() - t0)}ms`, { toolCallId: call.id, tool: name, builtin: true, ok, durationMs: Math.round(performance.now() - t0) }, { output });
        return untrusted ? toolMessage(call, wrapUntrusted(name, output)) : runtimeToolMessage(call, output);
      } catch (err) {
        if (err instanceof PauseSignal || err instanceof FinishSignal) throw err;
        if (!ext.ownTrail) trail?.record("tool.result", `${name} failed: ${q(errorMessage(err), 200)}`, { toolCallId: call.id, tool: name, builtin: true, ok: false, error: errorMessage(err).slice(0, 1000), durationMs: Math.round(performance.now() - t0) });
        return runtimeToolMessage(call, { ok: false, error: errorMessage(err) });
      }
    }
    const tool = granted.get(name);
    if (!tool) {
      ev.emit("error", { message: `model requested a tool that is not granted: ${name.slice(0, 80)}` });
      denied("tool_not_granted", `Blocked a call to ${q(name, 64)}: the tool is not granted to ${who}`, { tool: name.slice(0, 80), toolCallId: call.id }, );
      return runtimeToolMessage(call, { ok: false, error: `Tool "${name}" is not available to you. Use only the tools you were given.` });
    }
    ev.emit("tool_call", { toolCallId: call.id, tool: name, connector: tool.grant.connector, action: tool.grant.action, risk: tool.action.risk, inputPreview: preview(args, 2048) });
    const needsApproval = tool.action.risk === "high" && !p.hire.autoApprove;
    trail?.record("tool.call", `Called ${tool.grant.connector}.${tool.grant.action} (${tool.action.risk} risk)${needsApproval ? " — waiting for approval" : tool.action.risk === "high" ? " — auto-approved" : ""}`,
      { toolCallId: call.id, tool: name, connector: tool.grant.connector, action: tool.grant.action, risk: tool.action.risk, requiresApproval: needsApproval, credentialId: tool.grant.credentialId ?? null }, { input: args });
    if (needsApproval) {
      return pause(
        call,
        "tool",
        { connector: tool.grant.connector, action: tool.grant.action, input: args },
        `${p.hire.displayName} wants to run ${tool.grant.connector}.${tool.grant.action} (high risk)`,
      );
    }
    return executeConnector(call, tool, args);
  };

  /** Answer every queued tool call in order. Parallel-capable extension tools are pre-run concurrently. */
  const drainQueue = async () => {
    const precomputed = new Map<string, ChatMessage>();
    const parallelCalls = state.queue.filter((c) => extra.get(c.function.name)?.parallel);
    if (parallelCalls.length > 1 && !state.queue.some((c) => c.function.name === "finish")) {
      await mapLimit(parallelCalls, p.parallelism ?? 1, async (c) => {
        try {
          precomputed.set(c.id, await handleCall(c));
        } catch (err) {
          if (err instanceof PauseSignal || err instanceof FinishSignal) throw err;
          precomputed.set(c.id, runtimeToolMessage(c, { ok: false, error: errorMessage(err) }));
        }
      });
    }
    while (state.queue.length > 0) {
      const call = state.queue[0]!;
      const msg = await handleCall(call, precomputed);
      push(msg);
      state.queue.shift();
    }
  };

  /** §14.2: summarise older turns when the context grows past the threshold. */
  const maybeCompact = async () => {
    if (!p.compaction) return;
    const beforeTokens = countTokens(state.messages);
    if (beforeTokens <= p.compaction.atTokens) return;
    const head = Math.min(state.head ?? 2, state.messages.length);
    const plan = planCompaction(state.messages, head, p.compaction.keepTurns);
    if (!plan) return;
    const task = state.messages.slice(1, head).map((m) => m.content ?? "").join("\n\n");
    let resp;
    const cmsgs: ChatMessage[] = [
      { role: "system", content: compactionSystemPrompt() },
      { role: "user", content: `${task.slice(0, 8000)}\n\n--- EARLIER TRANSCRIPT TO SUMMARISE ---\n${renderTranscript(plan.older)}` },
    ];
    trailRequest("compaction", cmsgs);
    try {
      resp = await llm.chat({
        model: p.model,
        purpose: "compaction",
        temperature: 0,
        messages: cmsgs,
        metadata: { kazini_run_id: p.runId, kazini_purpose: "compaction" },
      });
    } catch (err) {
      ev.emit("error", { message: `context compaction failed: ${errorMessage(err)}` });
      trail?.record("llm.response", `Context compaction call failed: ${q(errorMessage(err), 200)}`, { model: p.model, purpose: "compaction", ok: false, error: errorMessage(err).slice(0, 1000) });
      return;
    }
    trailResponse("compaction", resp);
    metrics.inc("llm_calls");
    metrics.inc("memory_compactions");
    ev.emit("llm_call", { model: resp.model, purpose: "compaction", inputTokens: resp.usage.inputTokens, outputTokens: resp.usage.outputTokens, latencyMs: resp.latencyMs });
    await usage(resp.usage.inputTokens, resp.usage.outputTokens);
    state.compactions = (state.compactions ?? 0) + 1;
    const summary = summaryMessage(resp.message.content ?? "", state.compactions);
    state.messages = [...state.messages.slice(0, head), summary, ...plan.kept];
    p.sessionLog?.append(summary, "summary");
    const afterTokens = countTokens(state.messages);
    ev.emit("memory_compacted", { beforeTokens, afterTokens, turnsSummarised: plan.turnsSummarised, compaction: state.compactions });
    trail?.record("memory.compacted", `Compacted context from ~${beforeTokens} to ~${afterTokens} tokens (${plan.turnsSummarised} turns summarised)`,
      { beforeTokens, afterTokens, turnsSummarised: plan.turnsSummarised, compaction: state.compactions }, { summary: summary.content });
    // Persist so a resume after approval continues from the compacted conversation.
    await checkpoint();
  };

  try {
    // ---- Resume after a human decision -------------------------------------------------------
    if (state.pending) {
      const pending = state.pending;
      const approval = await api.getApproval(pending.approvalId);
      if (approval.status === "pending") {
        log.info({ runId: p.runId, approvalId: pending.approvalId }, "approval still pending; staying paused");
        return { kind: "paused", approvalId: pending.approvalId };
      }
      ev.emit("approval_resolved", { approvalId: pending.approvalId, status: approval.status, kind: pending.kind });
      if (pending.kind === "tool" && approval.status !== "approved") {
        const t = granted.get(pending.toolCall.function.name);
        const label = t ? `${t.grant.connector}.${t.grant.action}` : pending.toolCall.function.name;
        denied("approval_rejected", `Did not run ${label}: a human ${approval.status === "expired" ? "did not approve it in time" : "rejected the action"}`,
          { approvalId: pending.approvalId, status: approval.status, toolCallId: pending.toolCall.id, ...(t ? { connector: t.grant.connector, action: t.grant.action } : {}) });
      }
      await api.patchRun(p.runId, { status: "running" });
      if (p.taskId) await api.patchTask(p.taskId, { status: "in_progress" }).catch(() => undefined);
      lastMark = performance.now(); // time spent waiting for the human is not billable
      const call = pending.toolCall;
      let msg: ChatMessage;
      if (pending.kind === "ask_human") {
        msg = toolMessage(
          call,
          wrapUntrusted("ask_human", approval.status === "approved" || approval.comment
            ? { answered: true, answer: approval.comment ?? "(approved without comment)" }
            : { answered: false, note: `The human ${approval.status} the question without an answer. Proceed with your best judgement.` }),
        );
      } else if (pending.kind === "desktop") {
        if (approval.status === "approved") {
          // Re-run the same call; the api now has the person's answers. If something new needs asking, the loop pauses again.
          msg = await handleCall(call);
        } else {
          msg = runtimeToolMessage(call, { ok: false, status: approval.status, error: approval.status === "expired" ? "The person did not answer in time, so nothing was done on their computer. Do not retry; say what you could not do." : "The person declined. Nothing was done on their computer. Do not retry; say what you could not do.", ...(approval.comment ? { comment: approval.comment } : {}) });
        }
      } else if (approval.status === "approved") {
        const tool = granted.get(call.function.name);
        if (!tool) {
          msg = runtimeToolMessage(call, { ok: false, error: "This tool is no longer granted." });
        } else {
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(call.function.arguments || "{}");
          } catch {
            /* validated before pausing */
          }
          msg = await executeConnector(call, tool, args);
        }
      } else {
        msg = runtimeToolMessage(call, {
          ok: false,
          status: approval.status,
          error: `A human ${approval.status === "expired" ? "did not approve this action in time" : "rejected this action"}. Do not retry it.`,
          ...(approval.comment ? { comment: approval.comment } : {}),
        });
      }
      push(msg);
      if (state.queue[0]?.id === call.id) state.queue.shift();
      state.pending = undefined;
    }
    if (state.queue.length > 0) await drainQueue();

    // ---- Main loop -----------------------------------------------------------------------------
    while (state.step < cfg.agentMaxSteps) {
      const current = await api.getRunStatus(p.runId).catch(() => null);
      if (current && (current.status === "cancelled" || current.status === "failed")) {
        denied("cancelled", `${who} stopped: the run was ${current.status === "cancelled" ? "cancelled" : "marked failed"} while it was working`, { status: current.status, step: state.step });
        return { kind: "cancelled" };
      }
      if (budget <= 0) {
        ev.emit("log", { level: "warn", message: "Budget exhausted; stopping before next LLM call", budgetRemainingKes: budget });
        denied("budget_exhausted", `${who} stopped before the next model call: budget exhausted (KES ${Math.max(0, budget).toFixed(2)} remaining)`, { budgetRemainingKes: budget, step: state.step });
        return { kind: "budget_exhausted", state };
      }
      const lastStep = state.step === cfg.agentMaxSteps - 1;
      if (lastStep) {
        push({ role: "user", content: "You have reached your step limit. Call finish now with your best complete result." });
      }
      await maybeCompact();
      const toolChoice: ToolChoice = lastStep ? { type: "function", function: { name: "finish" } } : "auto";
      trailRequest("agent", state.messages, { tools: toolDefs.map((t) => t.function.name), toolChoice: lastStep ? "finish" : "auto" });
      let resp;
      try {
        resp = await llm.chat({
          model: p.model,
          messages: state.messages,
          tools: toolDefs,
          toolChoice,
          metadata: { kazini_run_id: p.runId, kazini_org_id: p.orgId },
        });
      } catch (err) {
        metrics.inc("llm_errors");
        ev.emit("error", { message: `LLM call failed: ${errorMessage(err)}`, step: state.step });
        trail?.record("llm.response", `Model call failed: ${q(errorMessage(err), 200)}`, { model: p.model, purpose: "agent", step: state.step, ok: false, error: errorMessage(err).slice(0, 1000) });
        await flushActive();
        return { kind: "failed", error: `LLM call failed: ${errorMessage(err)}`, state };
      }
      metrics.inc("llm_calls");
      metrics.inc("llm_input_tokens", resp.usage.inputTokens);
      metrics.inc("llm_output_tokens", resp.usage.outputTokens);
      ev.emit("llm_call", {
        model: resp.model,
        step: state.step,
        inputTokens: resp.usage.inputTokens,
        outputTokens: resp.usage.outputTokens,
        latencyMs: resp.latencyMs,
        finishReason: resp.finishReason,
        toolCalls: (resp.message.tool_calls ?? []).map((t) => t.function.name),
        preview: preview(resp.message.content ?? "", 500),
      });
      trailResponse("agent", resp);
      await usage(resp.usage.inputTokens, resp.usage.outputTokens);
      const msg = resp.message;
      {
        // Decision: the chosen next step plus the model's own visible text before the call (never hidden reasoning).
        const calls = msg.tool_calls ?? [];
        const rationale = msg.content && msg.content.trim() ? truncateBytes(msg.content.trim(), 2048) : null;
        if (calls.length) {
          const labels = calls.map(describeCall);
          const kind = decisionKind(calls);
          const head = labels.length === 1 ? labels[0]! : `${labels.slice(0, 3).join("; ")}${labels.length > 3 ? ` and ${labels.length - 3} more` : ""}`;
          trail?.record("decision", `Decided to ${head}`, { decision: kind, step: state.step, tools: calls.map((c) => c.function.name), toolCallIds: calls.map((c) => c.id), rationale });
        } else if (rationale) {
          trail?.record("decision", `Decided to finish with a direct answer: '${q(rationale, 120)}'`, { decision: "finish", step: state.step, tools: [], rationale });
        }
      }
      state.step += 1;
      push({ role: "assistant", content: msg.content, ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}) });
      if (msg.content && msg.content.trim()) ev.emit("message", { role: "assistant", preview: preview(msg.content, 2048) });
      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        const text = (msg.content ?? "").trim();
        if (!text) {
          push({ role: "user", content: "Please continue. Use a tool or call finish with your result." });
          continue;
        }
        throw new FinishSignal(text, text.split("\n").find((l) => l.trim())?.slice(0, 200) ?? "");
      }
      state.queue = [...msg.tool_calls];
      if (p.checkpointEachStep) await checkpoint();
      await drainQueue();
      if (p.checkpointEachStep) await checkpoint();
      void trail?.flush(); // per step, in the background (never blocks the loop)
    }
    await flushActive();
    denied("max_steps_reached", `${who} stopped: reached the limit of ${cfg.agentMaxSteps} steps without finishing`, { maxSteps: cfg.agentMaxSteps });
    return { kind: "failed", error: `Agent did not finish within ${cfg.agentMaxSteps} steps`, state };
  } catch (err) {
    if (err instanceof PauseSignal) return { kind: "paused", approvalId: err.approvalId };
    if (err instanceof FinishSignal) {
      await flushActive();
      return { kind: "finished", result: err.result, summary: err.summary };
    }
    throw err;
  }
}

