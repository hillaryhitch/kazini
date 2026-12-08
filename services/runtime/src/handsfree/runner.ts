/**
 * Handsfree (Freehand) as execution harness (docs/HANDSFREE.md, ARCHITECTURE 33). One run = one `freehand -p - --json`
 * process in an isolated, ephemeral workspace with its own FREEHAND_HOME. Same contract as the OpenCode runner:
 *  - memory: recalled before the run and put in the prompt; remember/recall only through the Kazini tool bridge, used from bash
 *    with `freehand mcp call kazini ...` (Freehand's model has one tool: bash), so every write passes the memory guard;
 *  - connections: connectors only through the bridge; the process never sees a credential;
 *  - approvals: the `pre_bash` hook asks Kazini policy; "ask" verdicts and high-risk connector actions become approvals and the
 *    run pauses, then continues after a human decides;
 *  - limits: Kazini counts model calls (Freehand cannot set max_turns for a headless run), enforces wall-clock, and the per-run
 *    LiteLLM virtual key carries the money cap; each ends the run with its own clean status;
 *  - nothing survives: workspace, FREEHAND_HOME (sessions, calltrace, AGENTS.md) are deleted after the trace is exported to the trail.
 */
import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunContext } from "../clients/api.js";
import type { Deps } from "../deps.js";
import type { RunEvents } from "../events.js";
import { splitBuiltinGrants } from "../agent/builtin.js";
import { finalizeOutcome, initialBudget, runExtraction, type PreparedAgent } from "../agent/executor.js";
import { screenImportedOutput, screenJsonOutput } from "../agent/imported.js";
import { freshState, type LoopOutcome } from "../agent/loop.js";
import { buildSystemPrompt, buildTaskMessage } from "../agent/prompt.js";
import { resolveGrantedTools } from "../agent/tools.js";
import { formatMemoryBlock, retrieveForTask } from "../memory/retrieval.js";
import { resolveMemoryScope } from "../memory/session.js";
import { q, type TrailRecorder } from "../trail.js";
import { errorMessage, nowIso, preview } from "../util.js";
import { startToolBridge } from "../opencode/bridge.js";
import { buildBridgeTools, type OcRunState, type PendingItem } from "../opencode/bridge-tools.js";
import { startEgressProxy } from "../opencode/egress.js";
import { mintVirtualKey, type VirtualKey } from "../opencode/litellm-keys.js";
import { collectOutputs, createWorkdir, type CollectedFile } from "../opencode/workdir.js";
import { assertNoSecrets, buildAgentsMd, buildChildEnv, buildFreehandConfig, bridgeCall, KEY_ENV, MCP_SERVER_ID } from "./config.js";
import { exportTrace, isBudgetError, JournalTail, parseEventLine, type HfEvent } from "./events.js";
import { startPolicyServer } from "./policy-server.js";
import type { PolicyContext } from "./policy.js";
import { cliVersion, resolveBin, runFreehandProcess } from "./process.js";
import { resolveProvider } from "./provider.js";

interface SavedHandsfree {
  round: number;
  pending: PendingItem[];
  partial: string;
  approvedShell: string[];
  approvedWebfetch: string[];
  approvedTools: string[];
  rejectedTools: string[];
  rejectedNotes: string[];
}
const MAX_ROUNDS = 3;
const HOOK = resolve(dirname(fileURLToPath(import.meta.url)), "../../bin/handsfree-hook.mjs");
const isBridgeCmd = (c: string) => /^\s*(\S*\/)?freehand\s+mcp\s+(call|tools)\s+kazini\b/.test(c);

const hfPromptNote = (softBudget: string) => `## Your workspace (Handsfree)
- You work in an isolated, temporary workspace (your current directory) that is deleted when you finish. Nothing survives except files you save under ./out (they become the run's deliverables: reports, data, code). Write complete files there.
- Your only tool is bash. Your memory and connected apps are managed by Kazini and reached with the command \`${bridgeCall("<tool>")}\`. Run \`freehand mcp tools ${MCP_SERVER_ID}\` to list the tools. Use \`${bridgeCall("recall")}\` and \`${bridgeCall("remember")}\` for memory. Do not create AGENTS.md, notes files or any "memory" files for later: they are discarded.
- You have no passwords or API keys; never ask for them or look for them. Do not read or change anything outside your current directory, and do not use any other freehand command.
- Commands outside the safe list, network access to other hosts and actions marked high risk need a human to approve them. A refused command was NOT run: do not look for another way around it, explain the blocker in your final answer.
- Typed deliverables: save a market map as out/market-map.json, a simulation model as out/simulation.json, tables and chart specs as out/analysis.json, and prose as out/report.md. These names are shown with a dedicated viewer.
- ${softBudget}
- Your final answer is the last message you write: make it the complete result (markdown is fine).`;

export async function executeHandsfreeRun(
  deps: Deps,
  ctx: RunContext,
  job: { orgId: string; runId: string; hireId: string; taskId?: string | null; resume?: boolean },
  trail: TrailRecorder,
  events: RunEvents,
): Promise<{ status: string }> {
  const hire = ctx.hire!;
  const hf = deps.cfg.handsfree;
  const run = ctx.run;
  const log = deps.log.child({ runId: job.runId, harness: "handsfree" });
  const taskId = ctx.task?.id ?? job.taskId;
  const divisionId = ctx.task?.divisionId ?? ctx.division?.id ?? null;
  const runInput = (run.input && typeof run.input === "object" ? run.input : {}) as Record<string, unknown>;
  const { prompt: inputPrompt, title: _t, taskId: _tid, maxMinutes: inputMax, ...restInput } = runInput;
  const title = ctx.task?.title || (typeof runInput.title === "string" ? runInput.title : "") || "Task";
  const description = ctx.task?.description || (typeof inputPrompt === "string" ? inputPrompt : "");
  const label = `'${q(title, 120)}'`;
  const saved = (run.output as { handsfree?: SavedHandsfree } | null | undefined)?.handsfree;
  const resuming = Boolean(job.resume && saved);
  const done = async (outcome: LoopOutcome, extraOutput?: Record<string, unknown>) => {
    events.emit(outcome.kind === "failed" ? "error" : "message", outcome.kind === "failed" ? { message: outcome.error } : { role: "assistant", preview: outcome.kind === "finished" ? outcome.result.slice(0, 2048) : "" });
    await events.flush();
    await finalizeOutcome(deps, { runId: job.runId, taskId, outcome, trail, label, extraOutput });
    deps.metrics.inc(`agent_runs_${outcome.kind}`);
    return { status: outcome.kind };
  };
  const failEarly = (msg: string) => done({ kind: "failed", error: msg });

  let workdir: Awaited<ReturnType<typeof createWorkdir>> | null = null;
  let bridge: Awaited<ReturnType<typeof startToolBridge>> | null = null;
  let proxy: Awaited<ReturnType<typeof startEgressProxy>> | null = null;
  let policySrv: Awaited<ReturnType<typeof startPolicyServer>> | null = null;
  let vkey: VirtualKey | null = null;
  try {
    // ---- pinned CLI ----------------------------------------------------------------------------------------------
    const bin = resolveBin(hf, deps.cfg.fakeLlm);
    let version: string;
    try { version = await cliVersion(bin, hf.extraEnv); } catch (e) { return failEarly(`The Handsfree (Freehand) CLI could not be started (${errorMessage(e)}). Set HANDSFREE_BIN or install freehand-ai ${hf.version} (commit ${hf.commit.slice(0, 8)}).`); }
    if (version !== hf.version) return failEarly(`Freehand ${version} is installed but ${hf.version} is pinned (HANDSFREE_VERSION). Refusing to run an untested version.`);
    const litellmBase = deps.cfg.litellm.baseUrl || (deps.cfg.fakeLlm ? "http://127.0.0.1:9/v1" : "");
    if (!litellmBase) return failEarly("LITELLM_BASE_URL is not set; Handsfree needs the model gateway.");

    // ---- resume: human decisions from the previous round ----------------------------------------------------------
    const approvedGrants = { shell: [...(saved?.approvedShell ?? [])], webfetch: [...(saved?.approvedWebfetch ?? [])] };
    const state: OcRunState = { sawUntrusted: false, pending: [], approvedTools: new Set(saved?.approvedTools ?? []), rejectedTools: new Set(saved?.rejectedTools ?? []) };
    const rejectedNotes = [...(saved?.rejectedNotes ?? [])];
    const decisions: string[] = [];
    let round = saved?.round ?? 1;
    if (resuming && saved) {
      let undecided = false;
      for (const p of saved.pending) {
        const a = await deps.api.getApproval(p.approvalId);
        if (a.status === "pending") { undecided = true; continue; }
        events.emit("approval_resolved", { approvalId: p.approvalId, status: a.status, kind: p.kind });
        const what = p.kind === "tool" ? `${p.connector}.${p.action}` : `${p.action} ${p.resource ?? ""}`.trim();
        if (a.status === "approved") {
          decisions.push(`APPROVED: ${what}`);
          if (p.kind === "tool" && p.inputHash) state.approvedTools.add(p.inputHash);
          else if (p.action === "shell" && p.resource) approvedGrants.shell.push(p.resource);
          else if (p.action === "webfetch" && p.resource) approvedGrants.webfetch.push(p.resource);
        } else {
          decisions.push(`REJECTED (${a.status}): ${what}. Do not retry it or find another way.`);
          rejectedNotes.push(what);
          if (p.kind === "tool" && p.inputHash) state.rejectedTools.add(p.inputHash);
          trail.record("policy.denied", `Did not run ${what}: a human ${a.status === "expired" ? "did not approve it in time" : "rejected the action"}`, { reason: "approval_rejected", approvalId: p.approvalId, status: a.status, connector: p.connector, action: p.action }, undefined, "system");
        }
      }
      if (undecided) return { status: "paused" };
      if (round >= MAX_ROUNDS) return failEarly(`Stopped after ${MAX_ROUNDS} approval rounds.`);
      round += 1;
    }

    if (!resuming) {
      await deps.api.patchRun(job.runId, { status: "running", startedAt: nowIso() });
      if (taskId) await deps.api.patchTask(taskId, { status: "in_progress" }).catch(() => undefined);
      trail.record("run.started", `${hire.displayName} started task '${q(title, 120)}' on Handsfree`, {
        status: "running", kind: "agent", harness: "handsfree", taskId: taskId ?? null, parentRunId: run.parentRunId ?? null, divisionId, inputSummary: q(description || title, 300),
      }, { title, description, input: restInput });
    } else {
      await deps.api.patchRun(job.runId, { status: "running" });
      if (taskId) await deps.api.patchTask(taskId, { status: "in_progress" }).catch(() => undefined);
    }
    const budget0 = initialBudget(hire, ctx);
    if (budget0 <= 0) {
      trail.record("policy.denied", "Budget exhausted before Handsfree was started", { reason: "budget_exhausted", source: "runtime" }, undefined, "system");
      return done({ kind: "budget_exhausted", state: freshState("", description || title) });
    }

    // ---- memory, tools, prompt (all decided by Kazini) --------------------------------------------------------------
    const split = splitBuiltinGrants(hire.toolGrants);
    const { tools: granted } = await resolveGrantedTools(split.connectorGrants, deps.connectors);
    const scope = resolveMemoryScope(ctx, { orgId: job.orgId, runId: job.runId, hireId: hire.id, divisionId });
    const hits = await retrieveForTask(deps, scope, `${title}\n${description}`, events);
    const memoryBlock = hits.length ? formatMemoryBlock(hits) : "";
    const bt = buildBridgeTools({ deps, ctx, hire, orgId: job.orgId, runId: job.runId, scope, events, state, granted, builtinEnabled: split.builtins, harness: "handsfree" });
    const toolSummaries = bt.tools.map((t) => `${t.name}: ${t.description.split(".")[0]}`);
    const maxMinutes = Math.min(hf.maxMinutes, typeof inputMax === "number" && inputMax > 0 ? inputMax : hf.maxMinutes);
    const usdBudget = Number.isFinite(budget0) && deps.cfg.pricing.usdKes > 0 ? budget0 / deps.cfg.pricing.usdKes : undefined;
    const softBudget = usdBudget !== undefined
      ? `Budget: this run has about $${usdBudget.toFixed(2)} of model spend, at most ${hf.maxTurns} steps and ${maxMinutes} minutes. Plan to finish within ${hf.softBudgetPct}% of that: save your deliverables early and give your final answer instead of exploring further. The run is stopped when a limit is reached.`
      : `Budget: this run has at most ${hf.maxTurns} steps and ${maxMinutes} minutes. Plan to finish well inside them: save your deliverables early and give your final answer instead of exploring further. The run is stopped when a limit is reached.`;
    const systemPrompt = buildSystemPrompt({
      templatePrompt: hire.systemPrompt, displayName: hire.displayName, title: hire.title, orgName: ctx.org?.name, skills: hire.skills ?? [], toolSummaries,
      divisionNote: divisionId ? `You are a member of the division "${ctx.division?.name ?? "team"}". Your result goes to the division lead.` : undefined, extraSystem: hfPromptNote(softBudget),
    });
    const taskText = buildTaskMessage(title, description, restInput);
    const parts = [taskText];
    if (memoryBlock) parts.push(memoryBlock);
    if (resuming && saved) {
      parts.push(`## Progress so far (from your previous attempt)\n${saved.partial.slice(0, 6000) || "(nothing recorded)"}`);
      parts.push(`## Human decisions\n${decisions.join("\n") || "(none)"}\nContinue from where you stopped and finish the task.${rejectedNotes.length ? ` Never retry: ${rejectedNotes.join("; ")}.` : ""}`);
    }
    const message = parts.join("\n\n");

    // ---- sandbox ------------------------------------------------------------------------------------------------------
    workdir = await createWorkdir(hf.workRoot, job.runId, "kz-hf");
    bridge = await startToolBridge(bt.tools);
    const litellmHost = (() => { try { return new URL(litellmBase).hostname.toLowerCase(); } catch { return ""; } })();
    const approvedHosts = approvedGrants.webfetch.map((u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } }).filter(Boolean);
    proxy = await startEgressProxy([litellmHost, ...hf.allowedHosts, ...approvedHosts].filter(Boolean), { upstream: hf.upstreamProxy || undefined, direct: [litellmHost] });

    // approvals raised by the pre_bash hook this round
    const hookPending: PendingItem[] = [];
    const policyCtx: PolicyContext = { workdir: workdir.work, forbidden: [workdir.dirs.home, workdir.dirs.data, workdir.dirs.config, workdir.dirs.cache, workdir.dirs.state, workdir.dirs.tmp], autoApprove: hire.autoApprove, shellAllow: hf.shellAllow, approvedShell: approvedGrants.shell, allowedHosts: [litellmHost, ...hf.allowedHosts].filter(Boolean), approvedHosts };
    policySrv = await startPolicyServer({
      ctx: policyCtx,
      async onVerdict(command, v) {
        if (v.action === "deny") {
          trail.record("policy.denied", `Handsfree was not allowed to run: ${q(command, 140)} (${v.reason})`, { reason: v.code, harness: "handsfree", shell: true }, undefined, "system");
          return;
        }
        if (v.action !== "ask") return;
        const existing = hookPending.find((p) => p.action === v.permission && p.resource === v.resource);
        if (existing) return existing.approvalId;
        const { approvalId } = await deps.api.createApproval({ orgId: job.orgId, runId: job.runId, hireId: hire.id, action: { connector: "handsfree", action: v.permission, input: { resource: v.resource } }, reason: `${hire.displayName} wants to ${v.permission === "shell" ? "run the shell command" : "reach"}: ${q(v.resource, 200)}` });
        hookPending.push({ approvalId, kind: "permission", connector: "handsfree", action: v.permission, resource: v.resource });
        deps.metrics.inc("approvals_requested");
        events.emit("approval_requested", { approvalId, kind: "tool", connector: "handsfree", action: v.permission, inputPreview: q(v.resource, 500), reason: "Handsfree policy needs a human to decide" });
        trail.record("approval.requested", `${hire.displayName} asked for approval to ${v.permission}: ${q(v.resource, 160)}`, { approvalId, kind: "tool", connector: "handsfree", action: v.permission, risk: "high", harness: "handsfree" }, { input: { resource: v.resource } });
        return approvalId;
      },
    });

    const model = hire.model || deps.cfg.litellm.model;
    let litellmKey = deps.cfg.litellm.apiKey;
    if (hf.virtualKeys && !deps.cfg.fakeLlm) {
      try {
        vkey = await mintVirtualKey({ baseUrl: litellmBase, masterKey: deps.cfg.litellm.apiKey, model, maxBudgetUsd: usdBudget, minutes: maxMinutes + 5, alias: `kazini-run-${job.runId}`, metadata: { orgId: job.orgId, hireId: hire.id, runId: job.runId } });
        litellmKey = vkey.key;
      } catch (e) { return failEarly(`Could not create a scoped model key for this run: ${errorMessage(e)}`); }
    }
    const provider = deps.cfg.fakeLlm ? "openai-chat" : await resolveProvider(hf.provider, litellmBase, deps.cfg.litellm.apiKey);
    const config = buildFreehandConfig({ hf, provider, litellmBaseUrl: litellmBase, model, bridgeUrl: bridge.url, bridgeToken: bridge.token, hookCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(HOOK)} ${policySrv.url} ${policySrv.token}`, proxyUrl: proxy.url });
    const configJson = JSON.stringify(config);
    const agentsMd = buildAgentsMd(systemPrompt);
    assertNoSecrets(configJson + agentsMd, [deps.cfg.litellm.apiKey, deps.cfg.internalToken, litellmKey]);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(`${workdir.dirs.home}/config.json`, configJson, { mode: 0o600 });
    await writeFile(`${workdir.dirs.home}/AGENTS.md`, agentsMd, { mode: 0o600 });
    const env = buildChildEnv({ hf, home: workdir.dirs.home, tmp: workdir.dirs.tmp, litellmKey, proxyUrl: proxy.url });
    env.PATH = `${dirname(process.execPath)}:${env.PATH}`;

    if (!resuming) {
      trail.record("context.built", `Built context for ${hire.displayName} on Handsfree (Freehand ${version}): ${granted.length} granted connector tool${granted.length === 1 ? "" : "s"}, ${bt.tools.length - granted.length} bridge tool${bt.tools.length - granted.length === 1 ? "" : "s"}, ${scope.namespaces.length} memory namespace${scope.namespaces.length === 1 ? "" : "s"}, model ${model} via ${provider}`, {
        harness: "handsfree", freehandVersion: version, freehandCommit: hf.commit, model, provider,
        systemPromptSha256: createHash("sha256").update(systemPrompt).digest("hex"),
        templateId: hire.templateId ?? null, grantedTools: granted.map((t) => ({ tool: t.name, connector: t.grant.connector, action: t.grant.action, risk: t.action.risk, credentialId: t.grant.credentialId ?? null })),
        bridgeTools: bt.names, namespaces: scope.namespaces, memoryEnabled: scope.enabled, budgetRemainingKes: Number.isFinite(budget0) ? budget0 : null,
        maxMinutes, maxTurns: hf.maxTurns, autoApprove: hire.autoApprove, scopedModelKey: Boolean(vkey), egressAllow: [litellmHost, ...hf.allowedHosts, ...approvedHosts].filter(Boolean),
        compaction: { enabled: true, thresholdTokens: hf.compactionTokens }, sandbox: { ephemeralWorkdir: true, ephemeralHarnessHome: true, nonRoot: process.getuid?.() !== 0 || hf.runAsUid !== undefined, persistentState: false },
      }, { systemPrompt, task: taskText, memoryBlock: memoryBlock || null });
    }

    // ---- run -------------------------------------------------------------------------------------------------------------
    const totals = trail.totals;
    let lastMark = performance.now();
    let budgetLeft = budget0;
    let stepText = "";
    let lastText = "";
    let modelCalls = 0;
    let resultEv: Extract<HfEvent, { type: "result" }> | null = null;
    let sessionPath = "";
    let tail: JournalTail | null = null;
    let kill: (r: string) => void = () => undefined;
    const toolNames = new Map<string, string>();

    const meter = async (inputTokens: number, outputTokens: number, costUsd = 0) => {
      const now = performance.now();
      const activeSeconds = Math.max(0, (now - lastMark) / 1000);
      lastMark = now;
      totals.activeSeconds = Math.round((totals.activeSeconds + activeSeconds) * 1000) / 1000;
      try {
        const r = await deps.api.reportUsage({ orgId: job.orgId, runId: job.runId, hireId: hire.id, ...(divisionId ? { divisionId } : {}), model, inputTokens, outputTokens, activeSeconds: Math.round(activeSeconds * 1000) / 1000 });
        budgetLeft = r.budgetRemainingKes;
        if (budgetLeft <= 0) kill("budget");
      } catch (e) { log.warn({ err: errorMessage(e) }, "usage report failed"); }
      void costUsd;
    };
    let chain: Promise<void> = Promise.resolve();
    const enqueue = (fn: () => Promise<void>) => { chain = chain.then(fn).catch((e) => log.warn({ err: errorMessage(e) }, "handsfree event handling failed")); };
    const handle = (ev: HfEvent) => {
      switch (ev.type) {
        case "session":
          sessionPath = ev.path;
          if (sessionPath && !tail) { tail = new JournalTail(`${sessionPath}/log/journal.jsonl`, (c) => enqueue(async () => {
            const costUsd = Math.round(c.costUsd * 1e6) / 1e6;
            totals.llmCalls += 1; totals.inputTokens += c.inputTokens; totals.outputTokens += c.outputTokens; totals.costUsd = Math.round((totals.costUsd + costUsd) * 1e6) / 1e6;
            trail.record("llm.response", `${model} call ${totals.llmCalls} finished (${c.inputTokens} in / ${c.outputTokens} out tokens) via Handsfree`, { model, purpose: "agent", harness: "handsfree", finishReason: c.status, inputTokens: c.inputTokens, outputTokens: c.outputTokens, costUsd }, undefined);
            await meter(c.inputTokens, c.outputTokens, costUsd);
          })); tail.start(); }
          break;
        case "model_call":
          modelCalls += 1; stepText = "";
          if (modelCalls > hf.maxTurns) kill("max_turns");
          break;
        case "text": stepText += ev.delta; if (stepText.trim()) lastText = stepText; break;
        case "result": resultEv = ev; break;
        case "tool_start": {
          const id = randomUUID();
          toolNames.set(ev.name, id);
          const cmd = String(ev.args.command ?? "");
          if (isBridgeCmd(cmd)) { // the bridge records its own trail entries
            if (!/\bkazini\s+(recall|remember)\b/.test(cmd)) totals.toolCalls += 1;
            break;
          }
          totals.toolCalls += 1;
          events.emit("tool_call", { toolCallId: id, tool: ev.name, inputPreview: preview(ev.args, 2048) });
          if (/\b(curl|wget)\b|https?:\/\//.test(cmd)) state.sawUntrusted = true;
          trail.record("tool.call", `Handsfree ran shell command: ${q(cmd, 140)}`, { toolCallId: id, tool: ev.name, harness: "handsfree", kind: "shell", risk: "high", requiresApproval: false, shell: true }, { input: ev.args });
          break;
        }
        case "tool_end": {
          const id = toolNames.get(ev.name) ?? randomUUID();
          const ok = /\[exit 0[,\]]/.test(ev.result) && !/^bash: blocked by hook/.test(ev.result);
          if (/^bash: blocked by hook/.test(ev.result)) {
            trail.record("tool.result", `shell command blocked by policy: ${q(ev.result, 200)}`, { toolCallId: id, tool: ev.name, harness: "handsfree", kind: "shell", ok: false, blocked: true }, { error: ev.result.slice(0, 2000) });
          } else if (!/freehand mcp/.test(ev.result)) {
            trail.record("tool.result", ok ? "shell command succeeded" : `shell command failed: ${q(ev.result, 200)}`, { toolCallId: id, tool: ev.name, harness: "handsfree", kind: "shell", ok }, ok ? { output: ev.result.slice(0, 20_000) } : { error: ev.result.slice(0, 2000) });
          }
          events.emit("tool_result", { toolCallId: id, tool: ev.name, ok, preview: preview(ev.result, 1024) });
          break;
        }
        default: break;
      }
    };

    const poll = setInterval(() => {
      deps.api.getRunStatus(job.runId).then((r) => { if (r.status === "cancelled") kill("cancelled"); }).catch(() => undefined);
    }, 3000);
    poll.unref();
    let result;
    try {
      result = await runFreehandProcess({
        bin, cwd: workdir.work, env, message, wallClockMs: maxMinutes * 60_000, uid: hf.runAsUid, gid: hf.runAsGid,
        onStart: (k) => { kill = k; },
        onLine: (line) => { const ev = parseEventLine(line); if (ev) handle(ev); },
        onStderr: () => undefined,
      });
    } finally { clearInterval(poll); }
    if (tail) await (tail as JournalTail).stop();
    await chain;
    await meter(0, 0); // time since the last call, so a run with no model calls is still billed
    await events.flush();

    // ---- export the call trace to the agent trail, then it is deleted with FREEHAND_HOME --------------------------------
    const tr = await exportTrace(workdir.dirs.home);
    trail.record("decision", `Exported the Handsfree call trace: ${tr.requests} request${tr.requests === 1 ? "" : "s"}, ${tr.responses} response${tr.responses === 1 ? "" : "s"}${tr.failures ? `, ${tr.failures} failed` : ""}`, { harness: "handsfree", calltrace: { requests: tr.requests, responses: tr.responses, failures: tr.failures, bytes: tr.bytes, statuses: tr.statuses } }, { calls: tr.summary, journal: tr.journal.slice(0, 100_000) }, "system");

    // ---- deliverables ----------------------------------------------------------------------------------------------------
    const allowPii = Boolean((ctx.memory?.policy as { allowPersonalData?: boolean } | undefined)?.allowPersonalData);
    const collected = await collectOutputs(workdir);
    const saved_: Array<{ name: string; id: string; version: number }> = [];
    for (const f of collected.files) {
      let kind: CollectedFile["kind"] = f.kind;
      const js = kind !== "report" ? screenJsonOutput(f.content, allowPii) : null;
      if (kind !== "report" && !js) kind = "report";
      const s = js ?? screenImportedOutput(f.content, allowPii);
      try {
        const r = await deps.api.saveArtifact(job.runId, { kind, name: f.path.slice(0, 200), content: s.text });
        saved_.push({ name: f.path, id: r.id, version: r.version });
        trail.record("decision", `Saved '${f.path}' (${f.bytes} bytes) as a run artifact${s.redactions ? `, ${s.redactions} item(s) redacted` : ""}`, { artifactId: r.id, version: r.version, kind, harness: "handsfree", redactions: s.redactions });
      } catch (e) { log.warn({ err: errorMessage(e) }, "artifact save failed"); }
    }
    for (const sk of collected.skipped) trail.record("decision", `Did not keep '${sk.path}': ${sk.reason}`, { harness: "handsfree", skipped: true, reason: sk.reason }, undefined, "system");

    // ---- outcome ---------------------------------------------------------------------------------------------------------
    const extra = { harness: "handsfree", freehandVersion: version, round, modelCalls, artifacts: saved_, egressBlocked: proxy.blocked.slice(0, 20) };
    if (proxy.blocked.length) trail.record("policy.denied", `Egress blocked for ${[...new Set(proxy.blocked)].slice(0, 5).join(", ")}`, { reason: "egress_blocked", hosts: [...new Set(proxy.blocked)].slice(0, 20), harness: "handsfree" }, undefined, "system");
    const rEv = resultEv as Extract<HfEvent, { type: "result" }> | null;
    if (result.killedReason === "cancelled") return done({ kind: "cancelled" });
    if (result.killedReason === "budget") return done({ kind: "budget_exhausted", state: freshState("", description || title) }, { ...extra, stopReason: "budget" });
    if (result.killedReason === "wall_clock") return done({ kind: "failed", error: `Stopped at the ${maxMinutes}-minute time limit for this run.` }, { ...extra, stopReason: "wall_clock" });
    if (result.killedReason === "max_turns") return done({ kind: "failed", error: `Stopped after ${hf.maxTurns} steps (the step limit for this run).` }, { ...extra, stopReason: "max_turns" });
    if ((rEv && rEv.status === "error" && isBudgetError(rEv.summary)) || (!rEv && isBudgetError(result.stderrTail))) {
      trail.record("policy.denied", "The model gateway refused further calls: the run's budget is used up", { reason: "budget_exhausted", source: "gateway", harness: "handsfree" }, undefined, "system");
      return done({ kind: "budget_exhausted", state: freshState("", description || title) }, { ...extra, stopReason: "budget" });
    }

    const wantsApproval = [...state.pending, ...hookPending];
    if (wantsApproval.length) {
      const next: SavedHandsfree = {
        round, pending: wantsApproval, partial: (lastText || stepText).slice(0, 6000),
        approvedShell: approvedGrants.shell, approvedWebfetch: approvedGrants.webfetch, approvedTools: [...state.approvedTools], rejectedTools: [...state.rejectedTools], rejectedNotes,
      };
      await trail.flush({ final: true });
      await deps.api.patchRun(job.runId, { status: "waiting_approval", output: { handsfree: next, ...trail.outputFlag() } });
      if (taskId) await deps.api.patchTask(taskId, { status: "waiting_approval" }).catch(() => undefined);
      return { status: "paused" };
    }

    const raw = rEv && rEv.status === "done" && rEv.summary.trim() ? rEv.summary : lastText || stepText;
    if ((result.exitCode !== 0 || (rEv && rEv.status === "error")) && !raw.trim()) {
      const why = (rEv && rEv.summary) || result.stderrTail.replace(/\u001b\[[0-9;]*m/g, "").trim().split("\n").slice(-2).join(" ") || `exit code ${result.exitCode}`;
      return done({ kind: "failed", error: `Handsfree failed: ${q(screenImportedOutput(why, false).text, 300)}` }, extra);
    }
    const screened = screenImportedOutput(raw, allowPii);
    if (screened.injectionSuspected) trail.record("decision", "Handsfree's final answer contains instruction-like text; it is treated as data only", { untrusted: true, injectionSuspected: true, harness: "handsfree" });
    let text = screened.text.trim();
    if (!text && saved_.length) text = `Handsfree finished and saved ${saved_.length} file${saved_.length === 1 ? "" : "s"}: ${saved_.map((s) => s.name).join(", ")}.`;
    if (!text) return done({ kind: "failed", error: "Handsfree finished without an answer." }, extra);
    const summary = text.replace(/\s+/g, " ").slice(0, 300);
    const outcome: LoopOutcome = { kind: "finished", result: text, summary };
    const state_ = freshState(systemPrompt, taskText, memoryBlock || undefined);
    state_.sawUntrusted = state.sawUntrusted;
    state_.messages.push({ role: "assistant", content: text });
    await runExtraction(deps, { state: state_, tools: [], extraTools: [], model, scope, sessionLog: undefined as never, taskText } as PreparedAgent, { orgId: job.orgId, runId: job.runId, hireId: hire.id, divisionId, result: text, events });
    return done(outcome, { ...extra, ...(screened.redactions ? { screening: { redactions: screened.redactions, injectionSuspected: screened.injectionSuspected } } : {}) });
  } catch (err) {
    log.error({ err: errorMessage(err) }, "handsfree run crashed");
    try { return await done({ kind: "failed", error: `Runtime error: ${errorMessage(err)}` }); } catch { throw err; }
  } finally {
    // Nothing Freehand wrote survives: workspace, FREEHAND_HOME (config, AGENTS.md, sessions, call trace), and its virtual key are removed.
    if (policySrv) await policySrv.stop().catch(() => undefined);
    if (bridge) await bridge.stop().catch(() => undefined);
    if (proxy) await proxy.stop().catch(() => undefined);
    if (vkey) await vkey.revoke();
    if (workdir) await workdir.destroy().catch((e) => log.warn({ err: errorMessage(e) }, "workdir cleanup failed"));
  }
}
