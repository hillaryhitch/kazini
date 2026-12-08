import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { POLICY_DENIAL_REASONS, TRAIL_KINDS } from "@kazini/shared";
import { executeAgentTask } from "../src/agent/executor.js";
import { executeDivisionRun } from "../src/division/orchestrator.js";
import { executeWorkflowRun } from "../src/workflow/engine.js";
import { FakeLlmClient } from "../src/llm/fake.js";
import type { ChatRequest, ChatResponse, LlmClient } from "../src/llm/types.js";
import { TrailRecorder } from "../src/trail.js";
import { ApiClient } from "../src/clients/api.js";
import { createLogger } from "../src/logger.js";
import { autoExecute, Backend, makeDeps, TOKEN } from "./harness.js";

let b: Backend;
beforeEach(async () => {
  b = new Backend();
  await b.start();
});
afterEach(async () => {
  await b.stop();
});

const SECRET = "sk-live-TOPSECRET-0123456789abcdefXYZ";

function agentRun(grants: Array<{ connector: string; action: string; credentialId?: string }>, extra: Record<string, unknown> = {}, task = { title: "Research mobile money adoption in Kenya", description: "Find recent adoption stats." }) {
  const hire = b.addHire({ toolGrants: grants, ...extra });
  const taskId = b.addTask({ hireId: hire.id, ...task });
  const run = b.addRun({ kind: "agent", refId: hire.id, taskId });
  return { hire, taskId, run, job: { orgId: b.orgId, runId: run.id, hireId: hire.id, taskId } };
}

/** Scripted LLM: replays the given assistant turns, then finishes. */
class ScriptedLlm implements LlmClient {
  readonly name = "scripted";
  calls: ChatRequest[] = [];
  constructor(private turns: Array<ChatResponse["message"]>) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.calls.push(req);
    if (req.purpose === "memory_extraction") return new FakeLlmClient({ latencyMs: 0 }).chat(req);
    const message = this.turns.shift() ?? { role: "assistant", content: "Done.", tool_calls: [{ id: `c${this.calls.length}`, type: "function", function: { name: "finish", arguments: JSON.stringify({ result: "All done", summary: "All done" }) } }] };
    return { message, finishReason: "tool_calls", usage: { inputTokens: 500, outputTokens: 50 }, latencyMs: 5, model: req.model };
  }
}

describe("agent trail (runtime)", () => {
  it("agent run produces the full ordered set of kinds; sensitive only in `sensitive`; no secrets anywhere", async () => {
    const credId = randomUUID();
    b.credentials.set(credId, { type: "api_key", data: { apiKey: SECRET } });
    const { job, run, hire } = agentRun([{ connector: "web-search", action: "search", credentialId: credId }, { connector: "slack", action: "post_message" }]);
    const deps = makeDeps(b);
    expect((await executeAgentTask(deps, job)).status).toBe("paused");
    const approvalId = [...b.approvals.keys()][0]!;
    b.decide(approvalId, "approved");
    await executeAgentTask(deps, { ...job, resume: true });
    expect(b.runs.get(run.id)!.status).toBe("succeeded");

    const entries = b.trailOf(run.id);
    const kinds = entries.map((e) => e.kind);
    // Ordered lifecycle.
    expect(kinds[0]).toBe("run.started");
    expect(kinds.indexOf("context.built")).toBeLessThan(kinds.indexOf("llm.request"));
    expect(kinds.indexOf("memory.read")).toBeLessThan(kinds.indexOf("llm.request"));
    expect(kinds[kinds.length - 1]).toBe("run.finished");
    for (const k of ["run.started", "context.built", "memory.read", "llm.request", "llm.response", "decision", "tool.call", "tool.result", "approval.requested", "memory.write", "run.finished"]) {
      expect(kinds).toContain(k);
    }
    // Every request is followed by its response; each decision follows a response.
    const reqs = kinds.filter((k) => k === "llm.request").length;
    expect(kinds.filter((k) => k === "llm.response").length).toBe(reqs);
    expect(kinds.every((k) => (TRAIL_KINDS as readonly string[]).includes(k))).toBe(true);
    // Tool call then result in order; the high-risk one waits for approval.
    const calls = entries.filter((e) => e.kind === "tool.call");
    expect(calls.map((c) => c.summary)).toEqual(["Called web-search.search (low risk)", "Called slack.post_message (high risk) — waiting for approval"]);
    expect(calls[0].data).toMatchObject({ connector: "web-search", action: "search", risk: "low", credentialId: credId });
    expect(calls[0].sensitive.input).toBeTruthy();
    expect(calls[0].data.input).toBeUndefined();
    const results = entries.filter((e) => e.kind === "tool.result");
    expect(results).toHaveLength(2);
    expect(results[0].data).toMatchObject({ ok: true, connector: "web-search" });
    expect(typeof results[0].data.durationMs).toBe("number");
    expect(results[0].sensitive.output).toBeTruthy();
    // LLM: full messages and content only in sensitive; metrics in data.
    const req = entries.find((e) => e.kind === "llm.request");
    expect(req.sensitive.messages[0].role).toBe("system");
    expect(req.data.messages).toBeUndefined();
    const resp = entries.find((e) => e.kind === "llm.response" && e.data.purpose === "agent");
    expect(resp.data).toMatchObject({ inputTokens: expect.any(Number), outputTokens: expect.any(Number), latencyMs: expect.any(Number), costUsd: expect.any(Number) });
    expect(resp.sensitive.toolCalls).toBeTruthy();
    expect(resp.data.content).toBeUndefined();
    // Context hashes, not the prompt, in data.
    const ctx = entries.find((e) => e.kind === "context.built");
    expect(ctx.data.systemPromptSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ctx.data.grantedTools.map((t: { tool: string }) => t.tool)).toEqual(["web-search__search", "slack__post_message"]);
    expect(ctx.data.model).toBeTruthy();
    expect(ctx.sensitive.systemPrompt).toContain("meticulous research analyst");
    expect(JSON.stringify(entries.map((e) => [e.summary, e.data]))).not.toContain("meticulous research analyst");
    // Decision rationale is the visible text (≤2KB) and names the step.
    const decisions = entries.filter((e) => e.kind === "decision");
    expect(decisions.map((d) => d.data.decision)).toEqual(expect.arrayContaining(["tool_call", "finish"]));
    expect(decisions.some((d) => /^Decided to call slack\.post_message \(high risk\)/.test(d.summary))).toBe(true);
    for (const d of decisions) if (d.data.rationale) expect(Buffer.byteLength(d.data.rationale)).toBeLessThanOrEqual(2048);
    // Totals on run.finished.
    const fin = entries[entries.length - 1];
    expect(fin.data.status).toBe("succeeded");
    expect(fin.data.totals.llmCalls).toBeGreaterThanOrEqual(3);
    expect(fin.data.totals.inputTokens).toBeGreaterThan(0);
    expect(fin.data.totals.toolCalls).toBe(2);
    // Summaries are one-liners.
    for (const e of entries) {
      expect(e.summary.length).toBeLessThanOrEqual(500);
      expect(e.summary).not.toMatch(/\n/);
      expect(e.actor).toBe("agent");
      expect(e.runId).toBe(run.id);
    }
    // The credential secret is never in any trail payload.
    expect(JSON.stringify(b.trail)).not.toContain(SECRET);
    expect(hire.id).toBeTruthy();
    // Batches carry idempotency keys.
    expect(b.trailBatches.every((x) => typeof x.key === "string" && x.key.length > 10)).toBe(true);
  });

  it("emits policy.denied for an ungranted tool and for budget exhaustion", async () => {
    const llm = new ScriptedLlm([
      { role: "assistant", content: "I'll email the summary.", tool_calls: [{ id: "x1", type: "function", function: { name: "gmail__send_email", arguments: "{\"to\":\"a@b.c\"}" } }] },
    ]);
    const a = agentRun([]);
    await executeAgentTask(makeDeps(b, { llm }), a.job);
    const denied = b.trailOf(a.run.id, "policy.denied");
    expect(denied).toHaveLength(1);
    expect(denied[0].data).toMatchObject({ reason: "tool_not_granted", tool: "gmail__send_email" });
    expect(denied[0].summary).toBe("Blocked a call to gmail__send_email: the tool is not granted to Amina");
    const dec = b.trailOf(a.run.id, "decision")[0];
    expect(dec.summary).toBe("Decided to call gmail__send_email (not granted)");
    expect(dec.data.rationale).toBe("I'll email the summary.");

    // Budget: tiny cap is used up by the first call.
    const llm2 = new ScriptedLlm([
      { role: "assistant", content: null, tool_calls: [{ id: "s1", type: "function", function: { name: "web-search__search", arguments: "{\"query\":\"x\"}" } }] },
    ]);
    const c = agentRun([{ connector: "web-search", action: "search" }], { budgetCapKes: 0.01 });
    const res = await executeAgentTask(makeDeps(b, { llm: llm2 }), c.job);
    expect(res.status).toBe("budget_exhausted");
    const d2 = b.trailOf(c.run.id, "policy.denied");
    expect(d2.map((d) => d.data.reason)).toEqual(["budget_exhausted"]);
    const fin = b.trailOf(c.run.id, "run.finished");
    expect(fin[0].data.status).toBe("budget_exhausted");
    for (const d of [...denied, ...d2]) expect((POLICY_DENIAL_REASONS as readonly string[]).includes(d.data.reason)).toBe(true);
  });

  it("records rejected approvals, ask_human and max steps as trail entries", async () => {
    const { job, run } = agentRun([{ connector: "slack", action: "post_message" }]);
    const deps = makeDeps(b);
    await executeAgentTask(deps, job);
    b.decide([...b.approvals.keys()][0]!, "rejected", "no");
    await executeAgentTask(deps, { ...job, resume: true });
    const denied = b.trailOf(run.id, "policy.denied");
    expect(denied[0].data).toMatchObject({ reason: "approval_rejected", status: "rejected", connector: "slack" });

    const ask = new ScriptedLlm([{ role: "assistant", content: "Need a decision.", tool_calls: [{ id: "q1", type: "function", function: { name: "ask_human", arguments: JSON.stringify({ question: "Which region should I cover?" }) } }] }]);
    const a = agentRun([]);
    expect((await executeAgentTask(makeDeps(b, { llm: ask }), a.job)).status).toBe("paused");
    const kinds = b.trailOf(a.run.id).map((e) => e.kind);
    expect(kinds.slice(-2)).toEqual(["ask.human", "approval.requested"]);
    expect(b.trailOf(a.run.id, "ask.human")[0].summary).toBe('Amina asked a human: "Which region should I cover?"');
    expect(b.trailOf(a.run.id, "decision")[0].data.decision).toBe("ask_human");

    // Max steps: a model that never finishes (plain tool calls each step, forced finish ignored).
    const loopy: LlmClient = { name: "loopy", chat: async (req) => ({ message: { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function", function: { name: "nope", arguments: "{}" } }] }, finishReason: "tool_calls", usage: { inputTokens: 10, outputTokens: 1 }, latencyMs: 1, model: req.model }) };
    const m = agentRun([]);
    const r = await executeAgentTask(makeDeps(b, { llm: loopy, env: { AGENT_MAX_STEPS: "3" } }), m.job);
    expect(r.status).toBe("failed");
    expect(b.trailOf(m.run.id, "policy.denied").map((d) => d.data.reason)).toContain("max_steps_reached");
  });

  it("a trail outage never fails the run; order is kept across retries; persistent outage sets trailIncomplete", async () => {
    // Brief outage: the first 4 posts fail, retries deliver everything in order.
    b.trailFailures = 4;
    const a = agentRun([{ connector: "web-search", action: "search" }]);
    expect((await executeAgentTask(makeDeps(b), a.job)).status).toBe("finished");
    const kinds = b.trailOf(a.run.id).map((e) => e.kind);
    expect(kinds[0]).toBe("run.started");
    expect(kinds[kinds.length - 1]).toBe("run.finished");
    expect(new Set(b.trailOf(a.run.id).map((e) => JSON.stringify(e))).size).toBe(kinds.length); // no duplicates
    expect((b.runs.get(a.run.id)!.output as Record<string, unknown>).trailIncomplete).toBeUndefined();

    // Permanent outage: the run still succeeds and says the trail is incomplete.
    b.trailFailures = Number.POSITIVE_INFINITY;
    const c = agentRun([{ connector: "web-search", action: "search" }]);
    expect((await executeAgentTask(makeDeps(b), c.job)).status).toBe("finished");
    const r = b.runs.get(c.run.id)!;
    expect(r.status).toBe("succeeded");
    expect((r.output as Record<string, unknown>).trailIncomplete).toBe(true);
    expect(b.trailOf(c.run.id)).toHaveLength(0);
  });

  it("recorder retries a batch with the same idempotency key", async () => {
    b.trailFailures = 2;
    const rec = new TrailRecorder(new ApiClient(b.apiUrl, TOKEN, { retries: 0 }), b.orgId, randomUUID(), createLogger("silent"), { retries: 3, retryBaseMs: 1, retryCapMs: 2 });
    rec.record("decision", "Decided to\n  finish", { password: "hunter2", inputTokens: 3 }, { headers: { Authorization: "Bearer x" } });
    await rec.flush({ final: true });
    expect(b.trail).toHaveLength(1);
    expect(b.trail[0].summary).toBe("Decided to finish");
    expect(b.trail[0].data).toEqual({ password: "[REDACTED]", inputTokens: 3 });
    expect(b.trail[0].sensitive).toEqual({ headers: { Authorization: "[REDACTED]" } });
    expect(rec.incomplete).toBe(false);
  });
});

describe("division and workflow trail (runtime)", () => {
  it("division lead records delegation.created/completed with readable summaries; members have their own trails", async () => {
    const lead = b.addHire({ displayName: "Lead Lucy" });
    const members = ["market", "data"].map((k) => b.addHire({ displayName: `Member ${k}` }));
    const division = {
      id: randomUUID(), name: "Research & Analysis", goal: "Size the SME lending market", status: "active", budgetCapKes: 100_000, spentKes: 0, leadHireId: lead.id,
      structure: { roles: [
        { key: "lead", title: "Head of Research", reportsTo: null, responsibilities: "Own the report", hireId: lead.id },
        { key: "market", title: "Market Intelligence Analyst", reportsTo: "lead", responsibilities: "Market sizing", hireId: members[0]!.id },
        { key: "data", title: "Data Analyst", reportsTo: "lead", responsibilities: "Numbers", hireId: members[1]!.id },
      ] },
    };
    b.divisions.set(division.id, division);
    const run = b.addRun({ kind: "division", refId: division.id, input: { goal: division.goal } });
    const deps = makeDeps(b);
    autoExecute(b, deps);
    expect((await executeDivisionRun(deps, { orgId: b.orgId, runId: run.id, divisionId: division.id, goal: division.goal })).status).toBe("finished");
    const entries = b.trailOf(run.id);
    const kinds = entries.map((e) => e.kind);
    expect(kinds[0]).toBe("run.started");
    expect(kinds).toEqual(expect.arrayContaining(["context.built", "llm.request", "llm.response", "decision", "delegation.created", "delegation.completed", "run.finished"]));
    expect(kinds.filter((k) => k === "delegation.created")).toHaveLength(2);
    const created = entries.filter((e) => e.kind === "delegation.created").map((e) => e.summary);
    expect(created.some((s) => /^Delegated '.+' to Market Intelligence Analyst \(Member market\)$/.test(s))).toBe(true);
    const decision = entries.find((e) => e.kind === "decision" && e.data.decision === "delegate");
    expect(decision.summary).toMatch(/^Decided to delegate '.+' to Market Intelligence Analyst; delegate '.+' to Data Analyst$/);
    // No generic tool.call for delegate.
    expect(entries.filter((e) => e.kind === "tool.call" && e.data.tool === "delegate")).toHaveLength(0);
    const completed = entries.filter((e) => e.kind === "delegation.completed");
    expect(completed.every((c) => c.data.status === "succeeded" && c.sensitive.result)).toBe(true);
    // Members' child runs have their own complete trails.
    const childIds = completed.map((c) => c.data.childRunId);
    for (const id of childIds) {
      const ck = b.trailOf(id).map((e) => e.kind);
      expect(ck[0]).toBe("run.started");
      expect(ck[ck.length - 1]).toBe("run.finished");
    }
  });

  it("workflow runs record workflow.node per node, connector calls, approvals and sandbox violations", async () => {
    const node = (id: string, type: string, config: Record<string, unknown> = {}, name = id) => ({ id, type, name, config, position: { x: 0, y: 0 } });
    b.connectorHandler = (body) => body.connector === "http"
      ? { body: { ok: false, error: "Destination 169.254.169.254 is a cloud metadata endpoint and is never allowed", code: "blocked" } }
      : { body: { ok: true, output: { results: ["x"] } } };
    const graph = {
      nodes: [
        node("t", "trigger.manual"),
        node("s", "connector.action", { connector: "web-search", action: "search", input: { query: "kes" }, credentialId: undefined }, "Search"),
        node("h", "http.request", { url: "http://169.254.169.254/latest", continueOnFail: true }, "Metadata"),
        node("c", "code.js", { code: "return require('fs')", continueOnFail: true }, "Sneaky"),
        node("a", "human.approval", { message: "Ship it?" }, "Approve"),
        node("o", "output", { value: "done" }, "Out"),
      ],
      edges: [
        { id: "e1", source: "t", target: "s" }, { id: "e2", source: "s", target: "h" }, { id: "e3", source: "h", target: "c" },
        { id: "e4", source: "c", target: "a" }, { id: "e5", source: "a", target: "o", sourceHandle: "approved" },
      ],
    };
    const wf = { id: randomUUID(), name: "Ops check", version: 1, graph };
    b.workflows.set(wf.id, wf);
    const run = b.addRun({ kind: "workflow", refId: wf.id, input: {} });
    const job = { orgId: b.orgId, runId: run.id, workflowId: wf.id, version: 1, input: {} };
    const deps = makeDeps(b);
    expect((await executeWorkflowRun(deps, job)).status).toBe("waiting_approval");
    b.decide([...b.approvals.keys()][0]!, "approved");
    expect((await executeWorkflowRun(deps, { ...job, resume: true })).status).toBe("succeeded");
    const entries = b.trailOf(run.id);
    const kinds = entries.map((e) => e.kind);
    expect(kinds[0]).toBe("run.started");
    expect(kinds[kinds.length - 1]).toBe("run.finished");
    const nodes = entries.filter((e) => e.kind === "workflow.node");
    expect(nodes.map((n) => n.data.nodeId)).toEqual(["t", "s", "h", "c", "a", "o"]);
    expect(nodes.find((n) => n.data.nodeId === "h").data.status).toBe("error");
    expect(nodes.find((n) => n.data.nodeId === "s").sensitive.output).toBeTruthy();
    expect(entries.every((e) => e.actor === "system")).toBe(true);
    const reasons = entries.filter((e) => e.kind === "policy.denied").map((e) => e.data.reason);
    expect(reasons).toEqual(["ssrf_blocked", "sandbox_violation"]);
    expect(kinds).toContain("approval.requested");
    expect(entries.filter((e) => e.kind === "tool.call").map((e) => e.data.connector)).toEqual(["web-search", "http"]);
  });
});
