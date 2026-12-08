/**
 * Tools OpenCode gets through the bridge. Each one reuses the runtime's native implementation, so memory
 * writes pass the api's memory guard, connector calls use the requester's connection from the vault, high-risk
 * actions need a human, and everything lands in the trail and the run's metering.
 */
import { createHash } from "node:crypto";
import type { Deps } from "../deps.js";
import type { RunEvents } from "../events.js";
import type { HireContext, RunContext } from "../clients/api.js";
import type { ExtraTool } from "../agent/loop.js";
import type { GrantedTool } from "../agent/tools.js";
import { wrapUntrusted, TOOL_OUTPUT_MAX_BYTES } from "../agent/prompt.js";
import { builtinTools } from "../agent/builtin.js";
import { memoryTools } from "../memory/retrieval.js";
import type { MemoryScopeInfo } from "../memory/session.js";
import { q } from "../trail.js";
import { errorMessage, preview, safeStringify, truncateBytes } from "../util.js";
import type { BridgeTool } from "./bridge.js";

export interface PendingItem {
  approvalId: string;
  kind: "tool" | "permission";
  /** tool: connector + action + input hash. permission: shell | webfetch | edit + the exact resource. */
  connector: string;
  action: string;
  resource?: string;
  inputHash?: string;
}

/** Mutable state shared by the bridge, the event handler and the final outcome. */
export interface OcRunState {
  /** Untrusted content (connector output, web pages, recalled memory) has entered the conversation. */
  sawUntrusted: boolean;
  pending: PendingItem[];
  /** Tool actions a human already approved or rejected in an earlier round (keys from `actionKey`). */
  approvedTools: Set<string>;
  rejectedTools: Set<string>;
}

export const actionKey = (connector: string, action: string, input: unknown) =>
  createHash("sha256").update(`${connector}\n${action}\n${canonical(input)}`).digest("hex").slice(0, 32);

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

export interface BridgeToolDeps {
  deps: Deps;
  ctx: RunContext;
  hire: HireContext;
  orgId: string;
  runId: string;
  scope: MemoryScopeInfo;
  events: RunEvents;
  state: OcRunState;
  granted: GrantedTool[];
  builtinEnabled: Set<string>;
  /** Which harness the bridge serves (names it in trail and events). */
  harness?: "opencode" | "handsfree";
}

const shortName = (n: string) => n.replace(/^kazini__/, "");

function fromExtra(t: ExtraTool, o: BridgeToolDeps): BridgeTool {
  const name = shortName(t.def.function.name);
  return {
    name,
    description: t.def.function.description,
    inputSchema: t.def.function.parameters as Record<string, unknown>,
    async call(args) {
      const t0 = performance.now();
      o.events.emit("tool_call", { toolCallId: `bridge-${name}`, tool: name, inputPreview: preview(args, 2048) });
      const { output, untrusted } = await t.run(args, { call: { id: `bridge-${name}`, type: "function", function: { name, arguments: "{}" } }, state: { v: 1, messages: [], step: 0, queue: [], extra: {} }, checkpoint: async () => undefined });
      if (untrusted) o.state.sawUntrusted = true;
      const isError = Boolean(output && typeof output === "object" && (output as { ok?: unknown }).ok === false);
      o.events.trail?.record("tool.call", `Called ${name} through the tool bridge`, { tool: name, builtin: true, bridge: true, risk: "low" }, { input: args });
      o.events.trail?.record("tool.result", `${name} ${isError ? "returned an error" : "succeeded"} in ${Math.round(performance.now() - t0)}ms`, { tool: name, builtin: true, bridge: true, ok: !isError, durationMs: Math.round(performance.now() - t0) }, { output });
      o.events.emit("tool_result", { toolCallId: `bridge-${name}`, tool: name, ok: !isError, durationMs: Math.round(performance.now() - t0), preview: preview(output, 1024) });
      return { text: untrusted ? wrapUntrusted(name, output) : truncateBytes(safeStringify(output), TOOL_OUTPUT_MAX_BYTES), isError };
    },
  };
}

function connectorTool(g: GrantedTool, o: BridgeToolDeps): BridgeTool {
  const { deps, runId, orgId, hire, state } = o;
  const label = `${g.grant.connector}.${g.grant.action}`;
  return {
    name: g.name,
    description: g.def.function.description,
    inputSchema: g.def.function.parameters as Record<string, unknown>,
    async call(args) {
      const key = actionKey(g.grant.connector, g.grant.action, args);
      const trail = o.events.trail;
      const needsApproval = g.action.risk === "high" && !hire.autoApprove && !state.approvedTools.has(key);
      o.events.emit("tool_call", { toolCallId: key, tool: g.name, connector: g.grant.connector, action: g.grant.action, risk: g.action.risk, inputPreview: preview(args, 2048) });
      trail?.record("tool.call", `Called ${label} (${g.action.risk} risk) through the tool bridge${needsApproval ? " — waiting for approval" : ""}`,
        { tool: g.name, connector: g.grant.connector, action: g.grant.action, risk: g.action.risk, requiresApproval: needsApproval, bridge: true, credentialId: g.grant.credentialId ?? null }, { input: args });
      if (state.rejectedTools.has(key)) {
        trail?.record("policy.denied", `${label} was rejected by a human earlier; not run again`, { reason: "approval_rejected", connector: g.grant.connector, action: g.grant.action, toolCallId: key }, undefined, "system");
        return { text: "A human rejected this exact action. Do not retry it or work around it; explain the blocker in your result.", isError: true };
      }
      if (needsApproval) {
        let p = state.pending.find((x) => x.kind === "tool" && x.inputHash === key);
        if (!p) {
          const { approvalId } = await deps.api.createApproval({ orgId, runId, hireId: hire.id, action: { connector: g.grant.connector, action: g.grant.action, input: args }, reason: `${hire.displayName} wants to run ${label} (high risk)` });
          p = { approvalId, kind: "tool", connector: g.grant.connector, action: g.grant.action, inputHash: key };
          state.pending.push(p);
          deps.metrics.inc("approvals_requested");
          o.events.emit("approval_requested", { approvalId, kind: "tool", connector: g.grant.connector, action: g.grant.action, inputPreview: preview(args, 2048), reason: `High risk action requested from inside ${o.harness === "handsfree" ? "Handsfree" : "OpenCode"}` });
          trail?.record("approval.requested", `${hire.displayName} asked for approval to run ${label} (high risk)`, { approvalId, kind: "tool", connector: g.grant.connector, action: g.grant.action, risk: "high", harness: o.harness ?? "opencode" }, { input: args });
        }
        return { text: `This action needs human approval and was NOT run (approval ${p.approvalId}). Do not retry it now. Finish the work that does not depend on it and say in your final answer that it is waiting for approval.`, isError: true };
      }
      const started = performance.now();
      let credential;
      let credentialId = g.grant.credentialId ?? null;
      if (!credentialId) credentialId = await deps.api.resolveConnection(runId, orgId, g.grant.connector).catch(() => null);
      if (credentialId) {
        try { credential = await deps.api.getCredential(credentialId, orgId, g.grant.connector, runId); }
        catch (e) {
          trail?.record("tool.result", `${label} not run: its credential is unavailable`, { tool: g.name, connector: g.grant.connector, action: g.grant.action, ok: false, error: "credential unavailable", credentialId, bridge: true });
          return { text: `Credential for ${g.grant.connector} is unavailable: ${errorMessage(e)}`, isError: true };
        }
      }
      deps.metrics.inc("tool_calls");
      const res = await deps.connectors.execute({ connector: g.grant.connector, action: g.grant.action, input: args, ...(credential ? { credential } : {}), orgId, runId });
      const durationMs = Math.round(performance.now() - started);
      if (!res.ok) deps.metrics.inc("tool_errors");
      trail?.record("tool.result", res.ok ? `${label} succeeded in ${durationMs}ms` : `${label} failed: ${q(res.error ?? "action failed", 200)}`,
        { tool: g.name, connector: g.grant.connector, action: g.grant.action, ok: res.ok, durationMs, credentialId, bridge: true, ...(res.ok ? {} : { error: (res.error ?? "action failed").slice(0, 1000), errorCode: res.code ?? null }) },
        res.ok ? { output: res.output ?? null } : { error: res.error ?? null });
      if (!res.ok && res.code === "blocked") trail?.record("policy.denied", `Connector blocked ${label}: ${q(res.error ?? "destination not allowed", 200)}`, { reason: "ssrf_blocked", connector: g.grant.connector, action: g.grant.action }, undefined, "system");
      o.events.emit("tool_result", { toolCallId: key, tool: g.name, connector: g.grant.connector, action: g.grant.action, ok: res.ok, durationMs, preview: preview(res.ok ? res.output : { error: res.error }, 1024) });
      state.sawUntrusted = true;
      return { text: wrapUntrusted(g.name, res.ok ? { ok: true, output: res.output } : { ok: false, error: res.error ?? "action failed" }), isError: !res.ok };
    },
  };
}

export function buildBridgeTools(o: BridgeToolDeps): { tools: BridgeTool[]; names: string[] } {
  const extras: ExtraTool[] = [
    ...memoryTools(o.deps, o.scope, o.runId, o.events, () => o.state.sawUntrusted),
    ...builtinTools(o.deps, { orgId: o.orgId, runId: o.runId, events: o.events }, o.builtinEnabled),
  ];
  const tools = [...extras.map((t) => fromExtra(t, o)), ...o.granted.map((g) => connectorTool(g, o))];
  return { tools, names: tools.map((t) => t.name) };
}
