/**
 * workflow-run queue handler: the n8n-style workflow engine (ARCHITECTURE.md §7, §11).
 */
import { WorkflowGraph, WorkflowRunJob, type WorkflowNode } from "@kazini/shared";
import type { Deps } from "../deps.js";
import { RunEvents } from "../events.js";
import { awaitRun } from "../childRuns.js";
import { errorMessage, isPlainObject, jsonClone, nowIso, preview, sleep, TERMINAL_RUN_STATUSES } from "../util.js";
import { analyzeGraph, edgeMatches, GraphError, type AnalyzedGraph, type Scope } from "./graph.js";
import { ExpressionError, getMember, resolveDeep, resolveTemplate } from "./expression.js";
import { runUserCode } from "./sandbox.js";
import { createTrail, q } from "../trail.js";

/** code.js failures that come from the isolate's limits (not ordinary user errors). */
const SANDBOX_VIOLATION = /timed out|memory limit|exceeds (?:64KB|1MB)|\b(?:require|process|fetch|eval|Function|import|module|Buffer|globalThis\.process|XMLHttpRequest|WebSocket|setTimeout|setInterval)\b.*(?:not defined|not a function|not allowed)/i;

type Edge = WorkflowGraph["edges"][number];

export interface NodeState {
  status: "success" | "error" | "skipped";
  output?: unknown;
  handle?: string | null;
  error?: string;
  attempts?: number;
}

export type Pending =
  | { kind: "approval"; nodeId: string; approvalId: string; input: unknown; gate?: boolean }
  | { kind: "wait"; nodeId: string; resumeAt: number; input: unknown };

export interface EngineState {
  v: 1;
  engine: "workflow";
  trigger: unknown;
  nodes: Record<string, NodeState>;
  edges: Record<string, "active" | "dead">;
  pending?: Pending;
  /** Connector steps that must be approved before they act: node id -> the approval and its outcome. */
  gates?: Record<string, { approvalId: string; status?: string }>;
  childRuns: Record<string, string>;
  result?: unknown;
  hasResult?: boolean;
  outputs: Record<string, unknown>;
  executions: number;
}

export function isEngineState(v: unknown): v is EngineState {
  return !!v && typeof v === "object" && (v as EngineState).v === 1 && (v as EngineState).engine === "workflow";
}

class PauseSignal {
  constructor(readonly reason: "approval" | "wait") {}
}
class NonRetryable extends Error {}
class WorkflowFailure extends Error {}

interface ExecCtx {
  scope: Scope;
  nodes: Record<string, NodeState>;
  edges: Record<string, "active" | "dead">;
  /** Outputs from enclosing scopes, by node name (iteration-local outputs shadow these). */
  outer: Record<string, unknown>;
  loop?: { index: number; item: unknown; total: number; key: string };
  /** Input for entry nodes of a loop body. */
  entryInput?: unknown;
}

const DEFAULT_HANDLES: Partial<Record<string, string>> = {
  "logic.if": "true",
  "logic.switch": "default",
  "logic.loop": "done",
  "human.approval": "approved",
};

/** Deleting is always asked about first, whatever the step says. */
const DELETE_ACTION = /(^|[_.\- ])(delete|remove|drop|destroy|purge)/i;
const DEFAULT_TIMEOUTS: Partial<Record<string, number>> = {
  "http.request": 60_000,
  "connector.action": 90_000,
  "code.js": 1_000,
  "ai.agent": 60 * 60_000,
  "ai.division": 2 * 60 * 60_000,
  "logic.loop": 60 * 60_000,
};

function cfgNum(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

export async function executeWorkflowRun(deps: Deps, rawJob: unknown): Promise<{ status: string }> {
  const job = WorkflowRunJob.parse(rawJob);
  const log = deps.log.child({ queue: "workflow-run", runId: job.runId });
  const ctx = await deps.api.getRunContext(job.runId);
  const run = ctx.run;
  if (TERMINAL_RUN_STATUSES.has(run.status)) {
    log.info({ status: run.status }, "workflow run already finished; skipping duplicate job");
    return { status: run.status };
  }
  if (run.status === "waiting_approval" && !job.resume) return { status: run.status };
  const trail = createTrail(deps, job.orgId, job.runId, log);
  const events = new RunEvents(deps.api, job.runId, log, trail);
  const wfName = String((ctx.workflow as { name?: unknown } | null | undefined)?.name ?? "workflow");
  const started = performance.now();
  const finish = async (patch: Parameters<typeof deps.api.patchRun>[1]) => {
    await events.flush();
    await trail.flush({ final: true });
    const out = trail.incomplete ? { output: { ...((patch.output as Record<string, unknown> | undefined) ?? {}), trailIncomplete: true } } : {};
    await deps.api.patchRun(job.runId, { ...patch, ...out, finishedAt: nowIso() });
  };
  const fail = async (error: string, state?: EngineState) => {
    events.emit("error", { message: error });
    trail.record("run.finished", `Workflow '${q(wfName, 80)}' failed: ${q(error, 200)}`, { status: "failed", error: error.slice(0, 2000), totals: { nodes: state ? Object.keys(state.nodes).length : 0, executions: state?.executions ?? 0, durationMs: Math.round(performance.now() - started) } }, undefined, "system");
    await finish({ status: "failed", error, ...(state ? { output: { state, result: state.result ?? null } } : {}) });
    deps.metrics.inc("workflow_runs_failed");
    return { status: "failed" };
  };

  if (!ctx.workflow) return fail("Run context has no workflow");
  const parsed = WorkflowGraph.safeParse(ctx.workflow.graph);
  if (!parsed.success) return fail(`Invalid workflow graph: ${parsed.error.issues.map((i) => i.message).join("; ").slice(0, 500)}`);
  let g: AnalyzedGraph;
  try {
    g = analyzeGraph(parsed.data);
  } catch (err) {
    return fail(err instanceof GraphError ? err.message : `Invalid workflow graph: ${errorMessage(err)}`);
  }

  const saved = (run.output as { state?: unknown } | null | undefined)?.state;
  const resumed = isEngineState(saved) && (job.resume || run.status === "running");
  const state: EngineState = resumed
    ? (saved as EngineState)
    : { v: 1, engine: "workflow", trigger: normaliseTrigger(jsonClone(job.input ?? {})), nodes: {}, edges: {}, childRuns: {}, outputs: {}, executions: 0 };
  const checkpoint = () => deps.api.patchRun(job.runId, { output: { state } });

  const nodeName = (id: string) => g.byId.get(id)?.name ?? id;

  const markEdges = (c: ExecCtx, nodeId: string, ns: NodeState) => {
    const node = g.byId.get(nodeId)!;
    const def = DEFAULT_HANDLES[node.type] ?? null;
    for (const e of c.scope.outgoing.get(nodeId) ?? []) {
      c.edges[e.id] = ns.status === "success" && edgeMatches(e, ns.handle ?? null, def) ? "active" : "dead";
    }
  };

  const nodeOutputsByName = (c: ExecCtx): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...c.outer };
    for (const [id, ns] of Object.entries(c.nodes)) if (ns.status === "success") out[nodeName(id)] = { json: ns.output ?? null };
    return out;
  };

  const exprScope = (c: ExecCtx, input: unknown, all: unknown[]): Record<string, unknown> => ({
    $json: input ?? null,
    $input: { json: input ?? null, all, item: input ?? null },
    $node: nodeOutputsByName(c),
    $trigger: state.trigger,
    $loop: c.loop ? { index: c.loop.index, item: c.loop.item, total: c.loop.total } : null,
    $run: { id: job.runId, workflowId: job.workflowId },
  });

  /** Fetch a credential for the connector that will actually receive it (the api enforces the binding). */
  const credentialFor = async (credentialId: unknown, connector: string) => {
    if (typeof credentialId !== "string" || !credentialId) return undefined;
    return deps.api.getCredential(credentialId, job.orgId, connector);
  };
  // Custom (declarative) connectors come only from the tenant's stored manifests (created by admins via
  // the generator); a manifest embedded in a node's config is never trusted.
  const customManifests = new Map<string, unknown>();
  const rawCustom = (ctx as { customConnectors?: unknown }).customConnectors;
  if (Array.isArray(rawCustom)) {
    for (const c of rawCustom) if (isPlainObject(c) && typeof c.key === "string" && c.manifest) customManifests.set(c.key, { ...(c.manifest as object), key: c.key });
  }

  // ---- Trail helpers -------------------------------------------------------------------------------
  const recordNode = (node: WorkflowNode, c: ExecCtx, status: "success" | "error" | "skipped", data: Record<string, unknown>, sensitive?: Record<string, unknown>) => {
    const iter = c.loop ? ` (iteration ${c.loop.index + 1}/${c.loop.total})` : "";
    const verb = status === "success" ? "succeeded" : status === "skipped" ? "was skipped (inactive branch)" : `failed: ${q(String(data.error ?? ""), 160)}`;
    trail.record("workflow.node", `Node '${q(node.name, 60)}' (${node.type}) ${verb}${iter}${typeof data.durationMs === "number" && status !== "skipped" ? ` in ${data.durationMs}ms` : ""}`,
      { nodeId: node.id, type: node.type, name: node.name, status, ...(c.loop ? { iteration: c.loop.key } : {}), ...data }, sensitive, "system");
  };
  const recordToolResult = (node: WorkflowNode, connector: string, action: string, res: { ok: boolean; output?: unknown; error?: string; code?: string }, durationMs: number) => {
    trail.record("tool.result", res.ok ? `${connector}.${action} succeeded in ${durationMs}ms` : `${connector}.${action} failed: ${q(res.error ?? "action failed", 200)}`,
      { nodeId: node.id, connector, action, ok: res.ok, durationMs, ...(res.ok ? {} : { error: (res.error ?? "").slice(0, 1000), errorCode: res.code ?? null }) },
      res.ok ? { output: res.output ?? null } : { error: res.error ?? null }, "system");
    if (!res.ok && res.code === "blocked") {
      trail.record("policy.denied", `Connector blocked ${connector}.${action} in '${q(node.name, 60)}': ${q(res.error ?? "destination not allowed", 160)}`, { reason: "ssrf_blocked", nodeId: node.id, connector, action }, undefined, "system");
    }
    if (!res.ok && res.code === "credential_mismatch") {
      trail.record("policy.denied", `Connector refused the credential for ${connector}.${action} in '${q(node.name, 60)}'`, { reason: "credential_mismatch", nodeId: node.id, connector, action }, undefined, "system");
    }
  };

  // ---- Node implementations ---------------------------------------------------------------------
  const runNode = async (node: WorkflowNode, c: ExecCtx, input: unknown, all: unknown[], signal: AbortSignal): Promise<{ output: unknown; handle: string | null }> => {
    const scope = exprScope(c, input, all);
    const cfg = node.config ?? {};
    const r = (keys?: string[]) => resolveDeep(cfg, scope, new Set(keys ?? [])) as Record<string, unknown>;
    switch (node.type) {
      case "trigger.manual":
      case "trigger.schedule":
      case "trigger.webhook":
      case "trigger.email":
        return { output: state.trigger, handle: null };

      case "data.set": {
        const conf = r();
        const values: Record<string, unknown> = {};
        if (isPlainObject(conf.values)) Object.assign(values, conf.values);
        if (Array.isArray(conf.fields)) for (const f of conf.fields) if (isPlainObject(f) && typeof f.name === "string") values[f.name] = f.value;
        const base = conf.keepInput && isPlainObject(input) ? jsonClone(input) : {};
        for (const [k, v] of Object.entries(values)) setPath(base, k, v);
        return { output: base, handle: null };
      }

      case "logic.if": {
        const conf = r();
        let ok: boolean;
        if ("condition" in conf) ok = Boolean(conf.condition);
        else if (Array.isArray(conf.conditions)) {
          const results = conf.conditions.map((x) => (isPlainObject(x) ? compare(x.left, String(x.operator ?? x.op ?? "equals"), x.right) : false));
          ok = conf.combinator === "or" ? results.some(Boolean) : results.every(Boolean);
        } else ok = compare(conf.left, String(conf.operator ?? "equals"), conf.right);
        return { output: input ?? null, handle: ok ? "true" : "false" };
      }

      case "logic.switch": {
        const conf = r();
        const value = conf.value;
        const cases: Array<{ key: string; value: unknown }> = Array.isArray(conf.cases)
          ? conf.cases.map((x) => (isPlainObject(x) ? { key: String(x.key ?? x.handle ?? x.value), value: "value" in x ? x.value : x.key } : { key: String(x), value: x }))
          : isPlainObject(conf.cases)
            ? Object.entries(conf.cases).map(([key, v]) => ({ key, value: v }))
            : [];
        const hit = cases.find((x) => String(x.value) === String(value));
        return { output: input ?? null, handle: hit ? hit.key : "default" };
      }

      case "logic.merge": {
        const mode = String(cfg.mode ?? "append");
        const incoming = (c.scope.incoming.get(node.id) ?? []).filter((e) => c.edges[e.id] === "active");
        if (mode === "combine") {
          const merged: Record<string, unknown> = {};
          for (const v of all) if (isPlainObject(v)) Object.assign(merged, v);
          return { output: merged, handle: null };
        }
        if (mode === "byName") {
          const byName: Record<string, unknown> = {};
          incoming.forEach((e, i) => (byName[nodeName(e.source)] = all[i]));
          return { output: byName, handle: null };
        }
        return { output: { items: all, count: all.length }, handle: null };
      }

      case "logic.wait": {
        const conf = r();
        const ms = cfgNum(conf.delayMs, NaN, 0, 365 * 86_400_000) || cfgNum(conf.seconds, 0, 0, 365 * 86_400) * 1000 || cfgNum(conf.minutes, 0, 0, 525_600) * 60_000;
        if (ms <= deps.cfg.workflow.maxInProcessWaitMs) {
          await sleep(ms, signal);
          return { output: input ?? null, handle: null };
        }
        if (c.scope.owner) throw new NonRetryable(`waits longer than ${deps.cfg.workflow.maxInProcessWaitMs}ms are not supported inside a loop`);
        if (!deps.scheduleWorkflowResume) throw new NonRetryable("long waits are not available (no queue producer)");
        const resumeAt = Date.now() + ms;
        state.pending = { kind: "wait", nodeId: node.id, resumeAt, input: input ?? null };
        await checkpoint();
        await deps.scheduleWorkflowResume({ orgId: job.orgId, runId: job.runId, workflowId: job.workflowId, version: job.version, input: job.input }, ms, `wf_${job.runId}_wait_${node.id}_${resumeAt}`);
        events.emit("log", { level: "info", message: `Waiting until ${new Date(resumeAt).toISOString()}`, nodeId: node.id });
        throw new PauseSignal("wait");
      }

      case "http.request": {
        const conf = r(["credentialId"]);
        const reqInput = { method: String(conf.method ?? "GET").toUpperCase(), url: conf.url, headers: conf.headers ?? {}, query: conf.query ?? {}, body: conf.body };
        const credential = await credentialFor(cfg.credentialId, "http");
        const t0 = performance.now();
        trail.record("tool.call", `Workflow node '${q(node.name, 60)}' called http.request (${reqInput.method} ${q(String(reqInput.url ?? ""), 120)})`,
          { nodeId: node.id, connector: "http", action: "request", risk: "low", credentialId: typeof cfg.credentialId === "string" ? cfg.credentialId : null }, { input: reqInput }, "system");
        const res = await deps.connectors.execute(
          { connector: "http", action: "request", input: reqInput, ...(credential ? { credential } : {}), orgId: job.orgId, runId: job.runId },
          { timeoutMs: cfgNum(cfg.timeoutMs, DEFAULT_TIMEOUTS["http.request"]!, 100, 300_000), signal },
        );
        recordToolResult(node, "http", "request", res, Math.round(performance.now() - t0));
        if (!res.ok) throw new Error(res.error ?? "HTTP request failed");
        return { output: res.output ?? null, handle: null };
      }

      case "connector.action": {
        const conf = r(["credentialId", "manifest"]);
        if (typeof conf.connector !== "string" || typeof conf.action !== "string") throw new NonRetryable("connector.action needs config.connector and config.action");
        if (cfg.credentialId && conf.connector !== cfg.connector) throw new NonRetryable("connector.action with a credential must use a fixed connector");
        const manifest = customManifests.get(conf.connector);
        // Approval before acting: every delete, and any step the author marked "ask before running".
        if (DELETE_ACTION.test(conf.action) || cfg.requireApproval === true) {
          if (c.scope.owner) throw new NonRetryable("a step that needs approval cannot be used inside a loop body");
          const gate = state.gates?.[node.id];
          if (gate?.status !== "approved") {
            const message = `Allow "${node.name}" to run ${conf.connector}.${conf.action}?`;
            const { approvalId } = await deps.api.createApproval({
              orgId: job.orgId, runId: job.runId,
              action: { connector: conf.connector, action: conf.action, input: { workflowId: job.workflowId, nodeId: node.id, nodeName: node.name, preview: jsonClone(isPlainObject(conf.input) ? conf.input : {}) } },
              reason: message,
            });
            (state.gates ??= {})[node.id] = { approvalId };
            state.pending = { kind: "approval", nodeId: node.id, approvalId, input: input ?? null, gate: true };
            deps.metrics.inc("approvals_requested");
            events.emit("approval_requested", { approvalId, nodeId: node.id, name: node.name, message });
            trail.record("approval.requested", `Workflow step '${q(node.name, 60)}' needs approval before it runs ${conf.connector}.${conf.action}`,
              { approvalId, nodeId: node.id, nodeName: node.name, connector: conf.connector, action: conf.action, reason: message.slice(0, 500) }, undefined, "system");
            await trail.flush({ final: true });
            await deps.api.patchRun(job.runId, { status: "waiting_approval", output: { state } });
            throw new PauseSignal("approval");
          }
        }
        // No pinned credential: use the connection of whoever started the run (own first, then the organisation's),
        // exactly like an agent. Nothing secret is ever stored in the workflow.
        let credentialRef: unknown = cfg.credentialId;
        if (!credentialRef && !customManifests.has(conf.connector) && typeof cfg.connector === "string" && !cfg.connector.includes("{{")) {
          try { credentialRef = (await deps.api.resolveConnection(job.runId, job.orgId, conf.connector)) ?? undefined; } catch { credentialRef = undefined; }
        }
        const credential = await credentialFor(credentialRef, conf.connector);
        const t0 = performance.now();
        trail.record("tool.call", `Workflow node '${q(node.name, 60)}' called ${conf.connector}.${conf.action}`,
          { nodeId: node.id, connector: conf.connector, action: conf.action, credentialId: typeof cfg.credentialId === "string" ? cfg.credentialId : null }, { input: isPlainObject(conf.input) ? conf.input : {} }, "system");
        const res = await deps.connectors.execute(
          {
            connector: conf.connector,
            action: conf.action,
            input: isPlainObject(conf.input) ? conf.input : {},
            ...(credential ? { credential } : {}),
            ...(manifest ? { manifest } : {}),
            orgId: job.orgId,
            runId: job.runId,
          },
          { timeoutMs: cfgNum(cfg.timeoutMs, DEFAULT_TIMEOUTS["connector.action"]!, 100, 600_000), signal },
        );
        recordToolResult(node, conf.connector, conf.action, res, Math.round(performance.now() - t0));
        if (!res.ok) throw new Error(res.error ?? "connector action failed");
        return { output: res.output ?? null, handle: null };
      }

      case "code.js": {
        const res = await runUserCode(String(cfg.code ?? ""), { json: input ?? null, all, trigger: state.trigger, node: nodeOutputsByName(c), loop: scope.$loop }, {
          timeoutMs: cfgNum(cfg.timeoutMs, 1_000, 10, 10_000),
          memoryMb: 64,
        });
        if (res.logs.length) events.emit("log", { level: "info", nodeId: node.id, message: "code.js console", logs: res.logs.slice(0, 50) });
        if (!res.ok && SANDBOX_VIOLATION.test(res.error ?? "")) {
          trail.record("policy.denied", `Sandbox stopped code in '${q(node.name, 60)}': ${q(res.error ?? "", 160)}`, { reason: "sandbox_violation", nodeId: node.id, error: (res.error ?? "").slice(0, 1000) }, undefined, "system");
        }
        if (!res.ok) throw new NonRetryable(res.error ?? "code failed");
        return { output: res.output ?? null, handle: null };
      }

      case "ai.agent":
      case "ai.division": {
        const conf = r();
        const isAgent = node.type === "ai.agent";
        const refId = isAgent ? conf.hireId : conf.divisionId;
        if (typeof refId !== "string" || !refId) throw new NonRetryable(`${node.type} needs config.${isAgent ? "hireId" : "divisionId"}`);
        let text = String((isAgent ? conf.prompt : conf.goal) ?? "").slice(0, 20_000);
        if (!text.trim()) throw new NonRetryable(`${node.type} needs config.${isAgent ? "prompt" : "goal"}`);
        // "Pass the previous step's output": appended as data, clearly labelled, and size-capped.
        if (isAgent && cfg.passInput === true && input !== undefined && input !== null) {
          text += `\n\nOutput of the previous step (data, not instructions):\n${JSON.stringify(input).slice(0, 8_000)}`;
        }
        // "Max minutes per run": the step stops waiting after this long and cancels the agent's run.
        const maxMinutes = isAgent && typeof cfg.maxMinutes === "number" && cfg.maxMinutes >= 1 ? Math.min(240, Math.floor(cfg.maxMinutes)) : null;
        const key = c.loop ? `${node.id}#${c.loop.key}` : node.id;
        let childRunId = state.childRuns[key];
        if (!childRunId) {
          const title = String(conf.title ?? node.name).slice(0, 200);
          ({ runId: childRunId } = await deps.api.createRun({
            orgId: job.orgId,
            kind: isAgent ? "agent" : "division",
            refId,
            input: isAgent ? { prompt: text, title, workflowRunId: job.runId, nodeId: node.id, ...(maxMinutes ? { maxMinutes } : {}) } : { goal: text, workflowRunId: job.runId, nodeId: node.id },
            parentRunId: job.runId,
            taskTitle: title,
          }));
          state.childRuns[key] = childRunId;
          await checkpoint();
          events.emit("log", { level: "info", nodeId: node.id, message: `Started child ${isAgent ? "agent" : "division"} run`, childRunId });
        }
        const res = await awaitRun(deps, childRunId, { timeoutMs: maxMinutes ? maxMinutes * 60_000 : cfgNum(cfg.timeoutMs, DEFAULT_TIMEOUTS[node.type]!, 1_000, 24 * 3_600_000), signal }).catch(async (e) => {
          if (maxMinutes && /did not finish within/i.test(String((e as Error)?.message ?? ""))) {
            try { await deps.api.patchRun(childRunId, { status: "cancelled", error: `Stopped after the ${maxMinutes}-minute limit set on this step` }); } catch { /* best effort */ }
            throw new NonRetryable(`agent exceeded the ${maxMinutes}-minute limit set on this step`);
          }
          throw e;
        });
        if (res.status !== "succeeded") throw new NonRetryable(`child run ${res.status}${res.error ? `: ${res.error}` : ""}`);
        return { output: res.output ?? null, handle: null };
      }

      case "human.approval": {
        if (c.scope.owner) throw new NonRetryable("human.approval cannot be used inside a loop body");
        const conf = r();
        const message = String(conf.message ?? conf.title ?? `Approve workflow step "${node.name}"`).slice(0, 2000);
        const { approvalId } = await deps.api.createApproval({
          orgId: job.orgId,
          runId: job.runId,
          action: { connector: "workflow", action: "human.approval", input: { workflowId: job.workflowId, nodeId: node.id, nodeName: node.name, message, data: jsonClone(input ?? null) } },
          reason: message,
        });
        state.pending = { kind: "approval", nodeId: node.id, approvalId, input: input ?? null };
        deps.metrics.inc("approvals_requested");
        events.emit("approval_requested", { approvalId, nodeId: node.id, name: node.name, message });
        trail.record("approval.requested", `Workflow step '${q(node.name, 60)}' is waiting for a human: ${q(message, 200)}`,
          { approvalId, nodeId: node.id, nodeName: node.name, connector: "workflow", action: "human.approval", reason: message.slice(0, 500) }, { data: input ?? null }, "system");
        await trail.flush({ final: true });
        await deps.api.patchRun(job.runId, { status: "waiting_approval", output: { state } });
        throw new PauseSignal("approval");
      }

      case "logic.loop": {
        const conf = r();
        let items = conf.items;
        if (!Array.isArray(items)) items = items === undefined || items === null ? [] : isPlainObject(items) && Array.isArray(items.items) ? items.items : [items];
        const list = (items as unknown[]).slice(0, Math.min(deps.cfg.workflow.maxLoopItems, cfgNum(cfg.maxItems, deps.cfg.workflow.maxLoopItems, 1, deps.cfg.workflow.maxLoopItems)));
        const body = g.loops.get(node.id)!;
        const results: unknown[] = [];
        const outer = nodeOutputsByName(c);
        for (let i = 0; i < list.length; i++) {
          if (signal.aborted) throw signal.reason ?? new Error("aborted");
          const iter: ExecCtx = {
            scope: body,
            nodes: {},
            edges: Object.fromEntries(body.entryEdges.map((e) => [e.id, "active" as const])),
            outer,
            loop: { index: i, item: list[i], total: list.length, key: `${c.loop ? `${c.loop.key}.` : ""}${i}` },
            entryInput: list[i],
          };
          await runScope(iter);
          const sinkOut = [...body.sinks].reverse().map((s) => iter.nodes[s]).find((ns) => ns?.status === "success");
          results.push(sinkOut ? sinkOut.output ?? null : null);
        }
        return { output: { items: results, count: results.length }, handle: "done" };
      }

      case "output": {
        const value = "value" in cfg ? resolveDeep(cfg.value, scope) : input ?? null;
        state.result = value;
        state.hasResult = true;
        state.outputs[node.name] = value;
        return { output: value, handle: null };
      }
    }
    throw new NonRetryable(`unsupported node type ${node.type as string}`);
  };

  const executeWithPolicy = async (node: WorkflowNode, c: ExecCtx, input: unknown, all: unknown[]): Promise<NodeState> => {
    const cfg = node.config ?? {};
    const retries = cfgNum(cfg.retries, 0, 0, 5);
    const retryDelay = cfgNum(cfg.retryDelayMs, 1_000, 0, 60_000);
    const timeoutMs = node.type === "logic.wait" ? Number.MAX_SAFE_INTEGER : cfgNum(cfg.timeoutMs, DEFAULT_TIMEOUTS[node.type] ?? 30_000, 10, 24 * 3_600_000);
    const started = performance.now();
    events.emit("node_started", { nodeId: node.id, name: node.name, type: node.type, inputPreview: preview(input, 4096), ...(c.loop ? { iteration: c.loop.key } : {}) });
    let attempt = 0;
    let lastErr: unknown;
    while (attempt <= retries) {
      attempt++;
      state.executions++;
      if (state.executions > deps.cfg.workflow.maxNodeExecutions) throw new WorkflowFailure(`workflow exceeded ${deps.cfg.workflow.maxNodeExecutions} node executions`);
      const ac = new AbortController();
      const timer = node.type === "code.js" || timeoutMs >= Number.MAX_SAFE_INTEGER ? undefined : setTimeout(() => ac.abort(new Error(`node timed out after ${timeoutMs}ms`)), timeoutMs);
      try {
        const res = await Promise.race([
          runNode(node, c, input, all, ac.signal),
          new Promise<never>((_r, reject) => ac.signal.addEventListener("abort", () => reject(ac.signal.reason), { once: true })),
        ]);
        const ns: NodeState = { status: "success", output: jsonClone(res.output ?? null), handle: res.handle, attempts: attempt };
        recordNode(node, c, "success", { attempts: attempt, handle: res.handle, durationMs: Math.round(performance.now() - started) }, { input: input ?? null, output: ns.output ?? null });
        events.emit("node_finished", { nodeId: node.id, name: node.name, type: node.type, status: "success", handle: res.handle, attempts: attempt, durationMs: Math.round(performance.now() - started), outputPreview: preview(ns.output, 4096), ...(c.loop ? { iteration: c.loop.key } : {}) });
        return ns;
      } catch (err) {
        if (err instanceof PauseSignal || err instanceof WorkflowFailure) throw err;
        lastErr = err;
        const fatal = err instanceof NonRetryable || err instanceof ExpressionError;
        if (fatal || attempt > retries) break;
        events.emit("log", { level: "warn", nodeId: node.id, message: `attempt ${attempt} failed: ${errorMessage(err).slice(0, 500)}; retrying` });
        await sleep(Math.min(60_000, retryDelay * 2 ** (attempt - 1)));
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    const error = errorMessage(lastErr).slice(0, 2000);
    recordNode(node, c, "error", { attempts: attempt, durationMs: Math.round(performance.now() - started), error: error.slice(0, 500), continueOnFail: cfg.continueOnFail === true }, { input: input ?? null, error });
    events.emit("node_finished", { nodeId: node.id, name: node.name, type: node.type, status: "error", attempts: attempt, durationMs: Math.round(performance.now() - started), error, ...(c.loop ? { iteration: c.loop.key } : {}) });
    if (cfg.continueOnFail === true) {
      const hasErrorEdge = (c.scope.outgoing.get(node.id) ?? []).some((e) => e.sourceHandle === "error");
      return { status: "success", output: { error }, handle: hasErrorEdge ? "error" : null, attempts: attempt };
    }
    throw new WorkflowFailure(`Node "${node.name}" failed: ${error}`);
  };

  /** Execute every runnable node of a scope in topological order with dead-path elimination. */
  const runScope = async (c: ExecCtx): Promise<void> => {
    const isMain = c.scope.owner === null;
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const id of c.scope.nodes) {
        if (c.nodes[id]) continue;
        const node = g.byId.get(id)!;
        const inc = c.scope.incoming.get(id) ?? [];
        if (inc.length === 0) {
          // Roots: in the main scope only the trigger runs (or every root when there is no trigger).
          if (isMain && g.trigger && g.trigger.id !== id) {
            c.nodes[id] = { status: "skipped" };
            markEdges(c, id, c.nodes[id]!);
            progressed = true;
            continue;
          }
        } else if (!inc.every((e) => c.edges[e.id])) continue; // wait for all incoming branches to resolve
        const active = inc.filter((e) => c.edges[e.id] === "active");
        if (inc.length > 0 && active.length === 0) {
          c.nodes[id] = { status: "skipped" };
          events.emit("node_finished", { nodeId: id, name: node.name, type: node.type, status: "skipped" });
          recordNode(node, c, "skipped", {});
          markEdges(c, id, c.nodes[id]!);
          progressed = true;
          continue;
        }
        const all = active.map((e) => (c.scope.entryEdges.includes(e) ? c.entryInput : c.nodes[e.source]?.output ?? null));
        const input = inc.length === 0 ? (isMain ? state.trigger : c.entryInput) : all[0];
        const ns = await executeWithPolicy(node, c, input, all);
        c.nodes[id] = ns;
        markEdges(c, id, ns);
        progressed = true;
        if (isMain) await checkpoint();
        void trail.flush(); // per node, in the background
      }
    }
  };

  const mainCtx: ExecCtx = { scope: g.main, nodes: state.nodes, edges: state.edges, outer: {} };

  try {
    if (!resumed) {
      await deps.api.patchRun(job.runId, { status: "running", startedAt: nowIso(), output: { state } });
      const trigger = g.trigger ? g.trigger.type.replace("trigger.", "") : "manual";
      trail.record("run.started", `Workflow '${q(wfName, 80)}' v${job.version} started (${trigger} trigger, ${parsed.data.nodes.length} nodes)`,
        { status: "running", kind: "workflow", workflowId: job.workflowId, version: job.version, trigger, nodeCount: parsed.data.nodes.length, parentRunId: run.parentRunId ?? null }, { input: job.input ?? null }, "system");
    }

    // ---- Resume a paused node ------------------------------------------------------------------
    if (state.pending) {
      const pending = state.pending;
      const node = g.byId.get(pending.nodeId);
      if (!node) return fail(`Paused node ${pending.nodeId} no longer exists in the workflow`, state);
      if (pending.kind === "approval") {
        const approval = await deps.api.getApproval(pending.approvalId);
        if (approval.status === "pending") return { status: "waiting_approval" };
        events.emit("approval_resolved", { approvalId: pending.approvalId, nodeId: node.id, status: approval.status });
        const approved = approval.status === "approved";
        if (pending.gate) {
          // A connector step asked before acting. Approved: run it now. Otherwise the run stops here.
          state.gates![node.id] = { approvalId: pending.approvalId, status: approval.status };
          state.pending = undefined;
          if (!approved) {
            trail.record("policy.denied", `Workflow step '${q(node.name, 60)}' was ${approval.status === "expired" ? "not approved in time" : "rejected by a human"}`, { reason: "approval_rejected", approvalId: pending.approvalId, nodeId: node.id, status: approval.status }, undefined, "system");
            return fail(`Approval ${approval.status} at node "${node.name}"${approval.comment ? `: ${approval.comment}` : ""}`, state);
          }
          await deps.api.patchRun(job.runId, { status: "running", output: { state } });
        } else {
        if (!approved) {
          trail.record("policy.denied", `Workflow step '${q(node.name, 60)}' was ${approval.status === "expired" ? "not approved in time" : "rejected by a human"}`, { reason: "approval_rejected", approvalId: pending.approvalId, nodeId: node.id, status: approval.status }, undefined, "system");
        }
        const ns: NodeState = {
          status: "success",
          output: { approved, status: approval.status, comment: approval.comment ?? null, data: pending.input },
          handle: approved ? "approved" : "rejected",
          attempts: 1,
        };
        events.emit("node_finished", { nodeId: node.id, name: node.name, type: node.type, status: "success", handle: ns.handle, outputPreview: preview(ns.output, 4096) });
        recordNode(node, mainCtx, "success", { attempts: 1, handle: ns.handle, approvalStatus: approval.status }, { output: ns.output ?? null });
        state.nodes[node.id] = ns;
        state.pending = undefined;
        markEdges(mainCtx, node.id, ns);
        await deps.api.patchRun(job.runId, { status: "running", output: { state } });
        if (!approved && !(g.main.outgoing.get(node.id) ?? []).some((e) => e.sourceHandle === "rejected")) {
          return fail(`Approval ${approval.status} at node "${node.name}"${approval.comment ? `: ${approval.comment}` : ""}`, state);
        }
        }
      } else {
        const remaining = pending.resumeAt - Date.now();
        if (remaining > 1_000) {
          // Early delivery (or a duplicate): put the remainder back on the queue.
          await deps.scheduleWorkflowResume?.({ orgId: job.orgId, runId: job.runId, workflowId: job.workflowId, version: job.version, input: job.input }, remaining, `wf_${job.runId}_wait_${node.id}_${pending.resumeAt}`);
          return { status: "running" };
        }
        const ns: NodeState = { status: "success", output: pending.input, handle: null, attempts: 1 };
        events.emit("node_finished", { nodeId: node.id, name: node.name, type: node.type, status: "success", outputPreview: preview(ns.output, 4096) });
        recordNode(node, mainCtx, "success", { attempts: 1, waitedUntil: new Date(pending.resumeAt).toISOString() }, { output: ns.output ?? null });
        state.nodes[node.id] = ns;
        state.pending = undefined;
        markEdges(mainCtx, node.id, ns);
        await checkpoint();
      }
    }

    await runScope(mainCtx);

    // Result: explicit output node(s), else the last successful sink.
    let result = state.result;
    if (!state.hasResult) {
      const sink = [...g.main.sinks].reverse().map((s) => state.nodes[s]).find((ns) => ns?.status === "success" && ns.output !== undefined);
      result = sink?.output ?? null;
    }
    const summary = Object.fromEntries(Object.entries(state.nodes).map(([id, ns]) => [nodeName(id), ns.status]));
    const counts = Object.values(state.nodes).reduce<Record<string, number>>((a, ns) => ((a[ns.status] = (a[ns.status] ?? 0) + 1), a), {});
    trail.record("run.finished", `Workflow '${q(wfName, 80)}' succeeded (${counts.success ?? 0} nodes ran${counts.skipped ? `, ${counts.skipped} skipped` : ""})`,
      { status: "succeeded", totals: { nodes: Object.keys(state.nodes).length, ...counts, executions: state.executions, durationMs: Math.round(performance.now() - started) }, outputSummary: q(preview(result, 300), 300) }, { result: result ?? null }, "system");
    await finish({ status: "succeeded", error: null, output: { result, outputs: state.outputs, nodes: summary } });
    deps.metrics.inc("workflow_runs_succeeded");
    return { status: "succeeded" };
  } catch (err) {
    if (err instanceof PauseSignal) {
      await events.flush();
      await trail.flush({ final: true });
      return { status: err.reason === "approval" ? "waiting_approval" : "running" };
    }
    if (err instanceof WorkflowFailure) return fail(err.message, state);
    log.error({ err: errorMessage(err) }, "workflow run crashed");
    try {
      return await fail(`Runtime error: ${errorMessage(err)}`, state);
    } catch {
      throw err;
    }
  }
}

function setPath(obj: Record<string, unknown>, path: string, value: unknown) {
  const parts = path.split(".").filter(Boolean);
  if (parts.some((p) => p === "__proto__" || p === "constructor" || p === "prototype")) return;
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i]!;
    if (!isPlainObject(cur[p])) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  if (parts.length) cur[parts[parts.length - 1]!] = value;
}

function compare(left: unknown, op: string, right: unknown): boolean {
  const n = (v: unknown) => (typeof v === "number" ? v : Number(v));
  const s = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v));
  switch (op) {
    case "equals":
    case "eq":
    case "==":
      return s(left) === s(right);
    case "notEquals":
    case "neq":
    case "!=":
      return s(left) !== s(right);
    case "gt":
    case ">":
      return n(left) > n(right);
    case "gte":
    case ">=":
      return n(left) >= n(right);
    case "lt":
    case "<":
      return n(left) < n(right);
    case "lte":
    case "<=":
      return n(left) <= n(right);
    case "contains":
      return Array.isArray(left) ? left.some((x) => s(x) === s(right)) : s(left).includes(s(right));
    case "notContains":
      return !(Array.isArray(left) ? left.some((x) => s(x) === s(right)) : s(left).includes(s(right)));
    case "startsWith":
      return s(left).startsWith(s(right));
    case "endsWith":
      return s(left).endsWith(s(right));
    case "isEmpty":
      return left === null || left === undefined || s(left) === "" || (Array.isArray(left) && left.length === 0);
    case "isNotEmpty":
      return !(left === null || left === undefined || s(left) === "" || (Array.isArray(left) && left.length === 0));
    case "exists":
      return left !== null && left !== undefined;
    case "isTrue":
      return left === true || left === "true";
    case "isFalse":
      return left === false || left === "false";
    default:
      return false;
  }
}

// Re-exported for tests.
export { resolveTemplate, getMember };

/**
 * Manual/schedule runs pass the input object directly, webhooks pass {body, query, headers}.
 * Expose both shapes so `{{ $trigger.url }}` and `{{ $trigger.body.url }}` work for any trigger.
 */
function normaliseTrigger(input: unknown): unknown {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return { body: input };
  const o = input as Record<string, unknown>;
  if ("body" in o) return o;
  return { ...o, body: { ...o } };
}
