/**
 * OpenCode as execution harness (ARCHITECTURE 33). One run = one `opencode run` process in an isolated, ephemeral
 * workspace. Kazini stays in charge of everything that matters:
 *  - memory: recalled before the run and injected into the prompt; remember/recall only through the tool bridge
 *    (so every write passes the memory guard); extraction after the run; OpenCode keeps no persistent session;
 *  - connections: connectors are reached through the bridge with vault credentials the process never sees;
 *  - approvals: an `ask` that headless OpenCode auto-rejects, or a high-risk connector action, becomes a Kazini
 *    approval; the run waits and continues after a human decides;
 *  - billing and limits: tokens and active minutes are metered to the hire; budget and wall-clock caps kill the process;
 *  - the trail: tool calls, shell commands, file edits and tokens are recorded (content sealed).
 */
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { isAbsolute, relative } from "node:path";
import type { HireContext, RunContext } from "../clients/api.js";
import type { Deps } from "../deps.js";
import type { RunEvents } from "../events.js";
import { builtinTools, splitBuiltinGrants } from "../agent/builtin.js";
import { finalizeOutcome, initialBudget, runExtraction, type PreparedAgent } from "../agent/executor.js";
import { screenImportedOutput, screenJsonOutput } from "../agent/imported.js";
import { freshState, type LoopOutcome } from "../agent/loop.js";
import { buildSystemPrompt, buildTaskMessage } from "../agent/prompt.js";
import { resolveGrantedTools } from "../agent/tools.js";
import { formatMemoryBlock, retrieveForTask } from "../memory/retrieval.js";
import { resolveMemoryScope } from "../memory/session.js";
import { q, type TrailRecorder } from "../trail.js";
import { errorMessage, nowIso, preview } from "../util.js";
import { startToolBridge } from "./bridge.js";
import { buildBridgeTools, type OcRunState, type PendingItem } from "./bridge-tools.js";
import { assertNoSecrets, BRIDGE_PREFIX, buildChildEnv, buildOpencodeConfig, type ApprovedGrants } from "./config.js";
import { startEgressProxy } from "./egress.js";
import { askTarget, classifyTool, isAskRejection, isPolicyDenial, parseAskStderr, parseEventLine, type OcEvent } from "./events.js";
import { mintVirtualKey, type VirtualKey } from "./litellm-keys.js";
import { cliVersion, resolveBin, runOpencodeProcess } from "./process.js";
import { collectOutputs, createWorkdir, type CollectedFile } from "./workdir.js";

interface SavedOpencode {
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
const OC_PROMPT_NOTE = `## Your workspace (OpenCode)
- You work in an isolated, temporary workspace that is deleted when you finish. Nothing in it survives except files you save under ./out (they become the run's deliverables: reports, data, code). Write complete files there.
- Your memory is managed by Kazini, not by this workspace: relevant notes are given to you below. Use the \`${BRIDGE_PREFIX}recall\` and \`${BRIDGE_PREFIX}remember\` tools for memory. Do not create AGENTS.md, notes files or any "memory" files for later: they are discarded.
- Connected apps are only reachable through the \`${BRIDGE_PREFIX}*\` tools. You have no passwords or API keys; never ask for them or look for them.
- Shell commands outside the safe list, web access and actions marked high risk need a human to approve them. If something is refused, do not look for another way around it: explain the blocker in your final answer.
- Typed deliverables: save a market map as out/market-map.json, a simulation model as out/simulation.json, tables and chart specs as out/analysis.json, and prose as out/report.md. These names are shown with a dedicated viewer.
- Your final answer is the last message you write: make it the complete result (markdown is fine).`;

export async function executeOpencodeRun(
  deps: Deps,
  ctx: RunContext,
  job: { orgId: string; runId: string; hireId: string; taskId?: string | null; resume?: boolean },
  trail: TrailRecorder,
  events: RunEvents,
): Promise<{ status: string }> {
  const hire = ctx.hire!;
  const oc = deps.cfg.opencode;
  const run = ctx.run;
  const log = deps.log.child({ runId: job.runId, harness: "opencode" });
  const taskId = ctx.task?.id ?? job.taskId;
  const divisionId = ctx.task?.divisionId ?? ctx.division?.id ?? null;
  const runInput = (run.input && typeof run.input === "object" ? run.input : {}) as Record<string, unknown>;
  const { prompt: inputPrompt, title: _t, taskId: _tid, maxMinutes: inputMax, ...restInput } = runInput;
  const title = ctx.task?.title || (typeof runInput.title === "string" ? runInput.title : "") || "Task";
  const description = ctx.task?.description || (typeof inputPrompt === "string" ? inputPrompt : "");
  const label = `'${q(title, 120)}'`;
  const saved = (run.output as { opencode?: SavedOpencode } | null | undefined)?.opencode;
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
  let vkey: VirtualKey | null = null;
  try {
    // ---- pinned CLI ----------------------------------------------------------------------------------------------
    const bin = resolveBin(oc, deps.cfg.fakeLlm);
    let version: string;
    try { version = await cliVersion(bin, oc.extraEnv); } catch (e) { return failEarly(`The OpenCode CLI could not be started (${errorMessage(e)}). Set OPENCODE_BIN or install opencode-ai@${oc.version}.`); }
    if (version !== oc.version) return failEarly(`OpenCode ${version} is installed but ${oc.version} is pinned (OPENCODE_VERSION). Refusing to run an untested version.`);
    const litellmBase = deps.cfg.litellm.baseUrl || (deps.cfg.fakeLlm ? "http://127.0.0.1:9/v1" : "");
    if (!litellmBase) return failEarly("LITELLM_BASE_URL is not set; OpenCode needs the model gateway.");

    // ---- resume: human decisions from the previous round ----------------------------------------------------------
    const approvedGrants: ApprovedGrants = { shell: [...(saved?.approvedShell ?? [])], webfetch: [...(saved?.approvedWebfetch ?? [])] };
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
      trail.record("run.started", `${hire.displayName} started task '${q(title, 120)}' on OpenCode`, {
        status: "running", kind: "agent", harness: "opencode", taskId: taskId ?? null, parentRunId: run.parentRunId ?? null, divisionId, inputSummary: q(description || title, 300),
      }, { title, description, input: restInput });
    } else {
      await deps.api.patchRun(job.runId, { status: "running" });
      if (taskId) await deps.api.patchTask(taskId, { status: "in_progress" }).catch(() => undefined);
    }
    const budget0 = initialBudget(hire, ctx);
    if (budget0 <= 0) {
      trail.record("policy.denied", "Budget exhausted before OpenCode was started", { reason: "budget_exhausted", source: "runtime" }, undefined, "system");
      return done({ kind: "budget_exhausted", state: freshState("", description || title) });
    }

    // ---- memory, tools, prompt (all decided by Kazini) --------------------------------------------------------------
    const split = splitBuiltinGrants(hire.toolGrants);
    const { tools: granted } = await resolveGrantedTools(split.connectorGrants, deps.connectors);
    const scope = resolveMemoryScope(ctx, { orgId: job.orgId, runId: job.runId, hireId: hire.id, divisionId });
    const hits = await retrieveForTask(deps, scope, `${title}\n${description}`, events);
    const memoryBlock = hits.length ? formatMemoryBlock(hits) : "";
    const bt = buildBridgeTools({ deps, ctx, hire, orgId: job.orgId, runId: job.runId, scope, events, state, granted, builtinEnabled: split.builtins });
    const toolSummaries = bt.tools.map((t) => `${BRIDGE_PREFIX}${t.name}: ${t.description.split(".")[0]}`);
    const systemPrompt = buildSystemPrompt({
      templatePrompt: hire.systemPrompt, displayName: hire.displayName, title: hire.title, orgName: ctx.org?.name, skills: hire.skills ?? [], toolSummaries,
      divisionNote: divisionId ? `You are a member of the division "${ctx.division?.name ?? "team"}". Your result goes to the division lead.` : undefined, extraSystem: OC_PROMPT_NOTE,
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
    workdir = await createWorkdir(oc.workRoot, job.runId);
    bridge = await startToolBridge(bt.tools);
    const litellmHost = (() => { try { return new URL(litellmBase).hostname.toLowerCase(); } catch { return ""; } })();
    const approvedHosts = approvedGrants.webfetch.map((u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } });
    // Auto-approved hires may fetch from the allow-list only; a fetch a human approved adds exactly that host.
    proxy = await startEgressProxy([litellmHost, ...oc.allowedHosts, ...approvedHosts].filter(Boolean), { upstream: oc.upstreamProxy || undefined, direct: [litellmHost] });
    const maxMinutes = Math.min(oc.maxMinutes, typeof inputMax === "number" && inputMax > 0 ? inputMax : oc.maxMinutes);
    let litellmKey = deps.cfg.litellm.apiKey;
    if (oc.virtualKeys && !deps.cfg.fakeLlm) {
      const usd = Number.isFinite(budget0) && deps.cfg.pricing.usdKes > 0 ? budget0 / deps.cfg.pricing.usdKes : undefined;
      try {
        vkey = await mintVirtualKey({ baseUrl: litellmBase, masterKey: deps.cfg.litellm.apiKey, model: hire.model || deps.cfg.litellm.model, maxBudgetUsd: usd, minutes: maxMinutes + 5, alias: `kazini-run-${job.runId}`, metadata: { orgId: job.orgId, hireId: hire.id, runId: job.runId } });
        litellmKey = vkey.key;
      } catch (e) { return failEarly(`Could not create a scoped model key for this run: ${errorMessage(e)}`); }
    }
    const model = hire.model || deps.cfg.litellm.model;
    const config = buildOpencodeConfig({ oc, litellmBaseUrl: litellmBase, model, bridgeUrl: bridge.url, bridgeToken: bridge.token, autoApprove: hire.autoApprove, approved: approvedGrants, systemPrompt });
    const configJson = JSON.stringify(config);
    assertNoSecrets(configJson, [deps.cfg.litellm.apiKey, deps.cfg.internalToken, litellmKey]);
    const env = buildChildEnv({ oc, dirs: workdir.dirs, configJson, litellmKey, proxyUrl: proxy.url });
    env.PATH = `${dirname(process.execPath)}:${env.PATH}`;

    if (!resuming) {
      trail.record("context.built", `Built context for ${hire.displayName} on OpenCode ${version}: ${granted.length} granted connector tool${granted.length === 1 ? "" : "s"}, ${bt.tools.length - granted.length} bridge tool${bt.tools.length - granted.length === 1 ? "" : "s"}, ${scope.namespaces.length} memory namespace${scope.namespaces.length === 1 ? "" : "s"}, model ${model}`, {
        harness: "opencode", opencodeVersion: version, model,
        systemPromptSha256: (await import("node:crypto")).createHash("sha256").update(systemPrompt).digest("hex"),
        templateId: hire.templateId ?? null, grantedTools: granted.map((t) => ({ tool: t.name, connector: t.grant.connector, action: t.grant.action, risk: t.action.risk, credentialId: t.grant.credentialId ?? null })),
        bridgeTools: bt.names, namespaces: scope.namespaces, memoryEnabled: scope.enabled, budgetRemainingKes: Number.isFinite(budget0) ? budget0 : null,
        maxMinutes, autoApprove: hire.autoApprove, scopedModelKey: Boolean(vkey), egressAllow: [litellmHost, ...oc.allowedHosts, ...approvedHosts].filter(Boolean), sandbox: { ephemeralWorkdir: true, nonRoot: process.getuid?.() !== 0 || oc.runAsUid !== undefined, persistentState: false },
      }, { systemPrompt, task: taskText, memoryBlock: memoryBlock || null });
    }

    // ---- run -------------------------------------------------------------------------------------------------------------
    const totals = trail.totals;
    let lastMark = performance.now();
    let budgetLeft = budget0;
    let stepText = "";
    let lastText = "";
    const askRejections: Array<{ permission: string; resource: string }> = [];
    const stderrAsks = new Set<string>();
    let sawFailure = "";
    let kill: (r: string) => void = () => undefined;

    const meter = async (inputTokens: number, outputTokens: number) => {
      const now = performance.now();
      const activeSeconds = Math.max(0, (now - lastMark) / 1000);
      lastMark = now;
      totals.activeSeconds = Math.round((totals.activeSeconds + activeSeconds) * 1000) / 1000;
      try {
        const r = await deps.api.reportUsage({ orgId: job.orgId, runId: job.runId, hireId: hire.id, ...(divisionId ? { divisionId } : {}), model, inputTokens, outputTokens, activeSeconds: Math.round(activeSeconds * 1000) / 1000 });
        budgetLeft = r.budgetRemainingKes;
        if (budgetLeft <= 0) kill("budget");
      } catch (e) { log.warn({ err: errorMessage(e) }, "usage report failed"); }
    };
    let chain: Promise<void> = Promise.resolve();
    const handle = (ev: OcEvent) => {
      chain = chain.then(async () => {
        switch (ev.type) {
          case "step_start": stepText = ""; break;
          case "text": stepText += ev.text; if (ev.text.trim()) lastText = stepText; break;
          case "error": sawFailure = ev.message; events.emit("log", { level: "warn", message: `OpenCode: ${ev.message}` }); break;
          case "step_finish": {
            const costUsd = Math.round((ev.costUsd || 0) * 1e6) / 1e6;
            totals.llmCalls += 1; totals.inputTokens += ev.inputTokens; totals.outputTokens += ev.outputTokens; totals.costUsd = Math.round((totals.costUsd + costUsd) * 1e6) / 1e6;
            trail.record("llm.response", `${model} step finished (${ev.inputTokens} in / ${ev.outputTokens} out tokens, ${ev.reason || "done"}) via OpenCode`, { model, purpose: "agent", harness: "opencode", finishReason: ev.reason, inputTokens: ev.inputTokens, outputTokens: ev.outputTokens, costUsd }, { content: stepText || null });
            if (stepText.trim()) events.emit("message", { role: "assistant", preview: stepText.slice(0, 2048) });
            await meter(ev.inputTokens, ev.outputTokens);
            break;
          }
          case "tool": {
            const cls = classifyTool(ev.tool);
            const rel = (p: unknown) => { const s = String(p ?? ""); return s && isAbsolute(s) && workdir ? relative(workdir.work, s) || "." : s; };
            const id = ev.id || randomUUID();
            if (cls === "bridge") { // the bridge already recorded the trail entries for these
              if (!["recall", "remember"].includes(ev.tool.slice(BRIDGE_PREFIX.length))) totals.toolCalls += 1;
              break;
            }
            totals.toolCalls += 1;
            const ask = isAskRejection(ev);
            const t = askTarget(ev);
            const what = cls === "shell" ? `shell command: ${q(String(ev.input.command ?? ""), 140)}` : cls === "file_write" ? `${ev.tool} ${rel(ev.input.filePath ?? ev.input.path)}` : cls === "file_read" ? `${ev.tool} ${q(rel(ev.input.filePath ?? ev.input.path ?? ev.input.pattern), 100)}` : cls === "web" ? `${ev.tool} ${q(String(ev.input.url ?? ev.input.query ?? ""), 140)}` : ev.tool;
            events.emit("tool_call", { toolCallId: id, tool: ev.tool, inputPreview: preview(ev.input, 2048) });
            if (cls === "web") state.sawUntrusted = true;
            trail.record("tool.call", `OpenCode ran ${what}${ask ? " — needs approval" : ""}`, {
              toolCallId: id, tool: ev.tool, harness: "opencode", kind: cls, risk: cls === "shell" || cls === "web" ? "high" : "low", requiresApproval: ask,
              ...(cls === "shell" ? { shell: true } : {}), ...(cls === "file_write" ? { file: rel(ev.input.filePath ?? ev.input.path) } : {}),
              ...(cls === "web" ? { url: String(ev.input.url ?? "").slice(0, 300) } : {}),
            }, { input: ev.input });
            if (ask) { askRejections.push(t); events.emit("tool_result", { toolCallId: id, tool: ev.tool, ok: false, error: "needs approval" }); break; }
            const denied = isPolicyDenial(ev);
            if (denied) trail.record("policy.denied", `OpenCode was not allowed to run ${what}`, { reason: "permission_denied", tool: ev.tool, harness: "opencode", ...(cls === "shell" ? { shell: true } : {}) }, undefined, "system");
            const ok = ev.status === "completed";
            trail.record("tool.result", ok ? `${what} succeeded in ${ev.durationMs}ms` : `${what} failed: ${q(ev.error || "error", 200)}`, { toolCallId: id, tool: ev.tool, harness: "opencode", kind: cls, ok, durationMs: ev.durationMs, ...(ok ? {} : { error: ev.error.slice(0, 500) }) }, ok ? { output: ev.output.slice(0, 20_000), ...(cls === "file_write" ? { content: String(ev.input.content ?? ev.input.newString ?? "").slice(0, 50_000) } : {}) } : { error: ev.error });
            events.emit("tool_result", { toolCallId: id, tool: ev.tool, ok, durationMs: ev.durationMs, preview: preview(ok ? ev.output : { error: ev.error }, 1024) });
            break;
          }
          default: break;
        }
      }).catch((e) => log.warn({ err: errorMessage(e) }, "opencode event handling failed"));
    };

    // Cancellation: the api marks the run cancelled; stop the process.
    const poll = setInterval(() => {
      deps.api.getRunStatus(job.runId).then((r) => { if (r.status === "cancelled") kill("cancelled"); }).catch(() => undefined);
    }, 3000);
    poll.unref();
    let result;
    try {
      result = await runOpencodeProcess({
        bin, cwd: workdir.work, env, message, wallClockMs: maxMinutes * 60_000, uid: oc.runAsUid, gid: oc.runAsGid,
        onStart: (k) => { kill = k; },
        onLine: (line) => { const ev = parseEventLine(line); if (ev) handle(ev); },
        onStderr: (chunk) => { for (const a of parseAskStderr(chunk)) stderrAsks.add(`${a.tool}\u0000${a.resource}`); },
      });
    } finally { clearInterval(poll); }
    await chain;
    await meter(0, 0); // time since the last step, so a run with no model events is still billed
    await events.flush();

    // ---- deliverables ----------------------------------------------------------------------------------------------------
    const allowPii = Boolean((ctx.memory?.policy as { allowPersonalData?: boolean } | undefined)?.allowPersonalData);
    const collected = await collectOutputs(workdir);
    const saved_: Array<{ name: string; id: string; version: number }> = [];
    for (const f of collected.files) {
      // JSON deliverables are screened string by string so they stay valid JSON; everything else as text.
      let kind: CollectedFile["kind"] = f.kind;
      const js = kind !== "report" ? screenJsonOutput(f.content, allowPii) : null;
      if (kind !== "report" && !js) kind = "report";
      const s = js ?? screenImportedOutput(f.content, allowPii);
      try {
        const r = await deps.api.saveArtifact(job.runId, { kind, name: f.path.slice(0, 200), content: s.text });
        saved_.push({ name: f.path, id: r.id, version: r.version });
        trail.record("decision", `Saved '${f.path}' (${f.bytes} bytes) as a run artifact${s.redactions ? `, ${s.redactions} item(s) redacted` : ""}`, { artifactId: r.id, version: r.version, kind, harness: "opencode", redactions: s.redactions });
      } catch (e) { log.warn({ err: errorMessage(e) }, "artifact save failed"); }
    }
    for (const sk of collected.skipped) trail.record("decision", `Did not keep '${sk.path}': ${sk.reason}`, { harness: "opencode", skipped: true, reason: sk.reason }, undefined, "system");

    // ---- outcome ---------------------------------------------------------------------------------------------------------
    const extra = { harness: "opencode", opencodeVersion: version, round, artifacts: saved_, egressBlocked: proxy.blocked.slice(0, 20) };
    if (proxy.blocked.length) trail.record("policy.denied", `Egress blocked for ${[...new Set(proxy.blocked)].slice(0, 5).join(", ")}`, { reason: "egress_blocked", hosts: [...new Set(proxy.blocked)].slice(0, 20), harness: "opencode" }, undefined, "system");
    if (result.killedReason === "cancelled") return done({ kind: "cancelled" });
    if (result.killedReason === "budget") return done({ kind: "budget_exhausted", state: freshState("", description || title) }, extra);
    if (result.killedReason === "wall_clock") return done({ kind: "failed", error: `Stopped at the ${maxMinutes}-minute limit for this run.` }, extra);

    // Asks the headless CLI auto-rejected (and any the stderr line reveals that no tool event carried) -> approvals.
    for (const s of stderrAsks) {
      const [tool, resource] = s.split("\u0000");
      const permission = tool === "bash" ? "shell" : tool === "webfetch" ? "webfetch" : "other";
      if (!askRejections.some((a) => a.permission === permission && a.resource === resource)) askRejections.push({ permission, resource: resource ?? "" });
    }
    const wantsApproval = [...state.pending];
    for (const a of askRejections) {
      if (wantsApproval.some((p) => p.kind === "permission" && p.action === a.permission && p.resource === a.resource)) continue;
      if (a.permission === "other") continue;
      const { approvalId } = await deps.api.createApproval({ orgId: job.orgId, runId: job.runId, hireId: hire.id, action: { connector: "opencode", action: a.permission, input: { resource: a.resource } }, reason: `${hire.displayName} wants to ${a.permission === "shell" ? "run the shell command" : a.permission === "webfetch" ? "fetch" : "use"}: ${q(a.resource, 200)}` });
      wantsApproval.push({ approvalId, kind: "permission", connector: "opencode", action: a.permission, resource: a.resource });
      deps.metrics.inc("approvals_requested");
      events.emit("approval_requested", { approvalId, kind: "tool", connector: "opencode", action: a.permission, inputPreview: q(a.resource, 500), reason: "OpenCode asked for permission" });
      trail.record("approval.requested", `${hire.displayName} asked for approval to ${a.permission}: ${q(a.resource, 160)}`, { approvalId, kind: "tool", connector: "opencode", action: a.permission, risk: "high", harness: "opencode" }, { input: { resource: a.resource } });
    }
    if (wantsApproval.length) {
      const next: SavedOpencode = {
        round, pending: wantsApproval, partial: (lastText || stepText).slice(0, 6000),
        approvedShell: approvedGrants.shell, approvedWebfetch: approvedGrants.webfetch, approvedTools: [...state.approvedTools], rejectedTools: [...state.rejectedTools], rejectedNotes,
      };
      await trail.flush({ final: true });
      await deps.api.patchRun(job.runId, { status: "waiting_approval", output: { opencode: next, ...trail.outputFlag() } });
      if (taskId) await deps.api.patchTask(taskId, { status: "waiting_approval" }).catch(() => undefined);
      return { status: "paused" };
    }

    const raw = lastText || stepText;
    if (result.exitCode !== 0 && !raw.trim()) {
      const why = sawFailure || result.stderrTail.replace(/\u001b\[[0-9;]*m/g, "").trim().split("\n").slice(-2).join(" ") || `exit code ${result.exitCode}`;
      return done({ kind: "failed", error: `OpenCode failed: ${q(screenImportedOutput(why, false).text, 300)}` }, extra);
    }
    const screened = screenImportedOutput(raw, allowPii);
    if (screened.injectionSuspected) trail.record("decision", "OpenCode's final answer contains instruction-like text; it is treated as data only", { untrusted: true, injectionSuspected: true, harness: "opencode" });
    let text = screened.text.trim();
    if (!text && saved_.length) text = `OpenCode finished and saved ${saved_.length} file${saved_.length === 1 ? "" : "s"}: ${saved_.map((s) => s.name).join(", ")}.`;
    if (!text) return done({ kind: "failed", error: "OpenCode finished without an answer." }, extra);
    const summary = text.replace(/\s+/g, " ").slice(0, 300);
    const outcome: LoopOutcome = { kind: "finished", result: text, summary };
    // Long-term memory: extracted by Kazini from the transcript we hold, through the same guard as native runs.
    const state_ = freshState(systemPrompt, taskText, memoryBlock || undefined);
    state_.sawUntrusted = state.sawUntrusted;
    state_.messages.push({ role: "assistant", content: text });
    await runExtraction(deps, { state: state_, tools: [], extraTools: [], model, scope, sessionLog: undefined as never, taskText } as PreparedAgent, { orgId: job.orgId, runId: job.runId, hireId: hire.id, divisionId, result: text, events });
    return done(outcome, { ...extra, ...(screened.redactions ? { screening: { redactions: screened.redactions, injectionSuspected: screened.injectionSuspected } } : {}) });
  } catch (err) {
    log.error({ err: errorMessage(err) }, "opencode run crashed");
    try { return await done({ kind: "failed", error: `Runtime error: ${errorMessage(err)}` }); } catch { throw err; }
  } finally {
    // Nothing OpenCode wrote survives: workspace, database, caches, logs and its virtual key are all removed.
    if (bridge) await bridge.stop().catch(() => undefined);
    if (proxy) await proxy.stop().catch(() => undefined);
    if (vkey) await vkey.revoke();
    if (workdir) await workdir.destroy().catch((e) => log.warn({ err: errorMessage(e) }, "workdir cleanup failed"));
  }
}
