import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { executeDivisionRun } from "../src/division/orchestrator.js";
import { FakeLlmClient } from "../src/llm/fake.js";
import type { ChatRequest, ChatResponse, LlmClient } from "../src/llm/types.js";
import { autoExecute, Backend, makeDeps } from "./harness.js";

let b: Backend;
beforeEach(async () => {
  b = new Backend();
  await b.start();
});
afterEach(async () => {
  await b.stop();
});

function setupDivision() {
  const lead = b.addHire({ displayName: "Lead Lucy", systemPrompt: "You lead research." });
  const members = ["analyst", "data", "writer"].map((k) => b.addHire({ displayName: `Member ${k}`, toolGrants: k === "analyst" ? [{ connector: "web-search", action: "search" }] : [] }));
  const division = {
    id: randomUUID(),
    name: "Research & Analysis",
    goal: "Assess the market for SME lending in Kenya",
    status: "active",
    budgetCapKes: 100_000,
    spentKes: 0,
    leadHireId: lead.id,
    structure: {
      roles: [
        { key: "lead", title: "Head of Research", reportsTo: null, responsibilities: "Own the report", hireId: lead.id },
        { key: "analyst", title: "Research Analyst", reportsTo: "lead", responsibilities: "Desk research", hireId: members[0]!.id },
        { key: "data", title: "Data Analyst", reportsTo: "lead", responsibilities: "Numbers", hireId: members[1]!.id },
        { key: "writer", title: "Copywriter", reportsTo: "lead", responsibilities: "Write-up", hireId: members[2]!.id },
      ],
    },
  };
  b.divisions.set(division.id, division);
  const run = b.addRun({ kind: "division", refId: division.id, input: { goal: division.goal } });
  return { lead, members, division, run, job: { orgId: b.orgId, runId: run.id, divisionId: division.id, goal: division.goal } };
}

/** Wraps the fake LLM and measures how many member runs are in flight at once. */
class TrackingLlm implements LlmClient {
  readonly name = "tracking";
  inflight = 0;
  maxInflight = 0;
  private fake = new FakeLlmClient({ latencyMs: 0 });
  async chat(req: ChatRequest): Promise<ChatResponse> {
    const isMember = !req.tools?.some((t) => t.function.name === "delegate") && req.purpose !== "memory_extraction" && req.purpose !== "compaction";
    if (isMember) {
      this.inflight++;
      this.maxInflight = Math.max(this.maxInflight, this.inflight);
      await new Promise((r) => setTimeout(r, 60));
      this.inflight--;
    }
    return this.fake.chat(req);
  }
}

describe("division orchestrator", () => {
  it("delegates to 3 members in parallel and finishes with a markdown report", async () => {
    const { run, division, members, lead, job } = setupDivision();
    const llm = new TrackingLlm();
    const deps = makeDeps(b, { llm });
    autoExecute(b, deps);
    const res = await executeDivisionRun(deps, job);
    expect(res.status).toBe("finished");
    const r = b.runs.get(run.id)!;
    expect(r.status).toBe("succeeded");
    const out = r.output as any;
    expect(out.result).toMatch(/^# Division report/);
    expect(out.result).toContain("### Analyst");
    expect(out.result).toContain("### Writer");
    expect(out.delegations).toHaveLength(3);

    // child tasks + runs, linked to the division run and root task
    const children = [...b.runs.values()].filter((x) => x.parentRunId === run.id);
    expect(children).toHaveLength(3);
    expect(children.every((c) => c.status === "succeeded" && c.kind === "agent")).toBe(true);
    expect(new Set(children.map((c) => c.refId))).toEqual(new Set(members.map((m) => m.id)));
    const rootTask = [...b.tasks.values()].find((t) => t.parentTaskId === null && t.divisionId === division.id)!;
    expect(rootTask.status).toBe("done");
    expect(rootTask.result.result).toContain("Division report");
    const childTasks = [...b.tasks.values()].filter((t) => t.parentTaskId === rootTask.id);
    expect(childTasks).toHaveLength(3);
    expect(childTasks.every((t) => t.status === "done")).toBe(true);

    // parallelism: members ran concurrently
    expect(llm.maxInflight).toBeGreaterThanOrEqual(2);
    expect(llm.maxInflight).toBeLessThanOrEqual(3);

    // delegation events
    const del = b.eventsOf(run.id, "delegation");
    expect(del.filter((e) => e.data.phase === "delegated")).toHaveLength(3);
    expect(del.filter((e) => e.data.phase === "completed")).toHaveLength(3);

    // spend accrues per member hire and to the division
    for (const m of members) expect(b.usage.some((u) => u.hireId === m.id && u.divisionId === division.id)).toBe(true);
    expect(b.usage.some((u) => u.hireId === lead.id && u.divisionId === division.id)).toBe(true);
    expect(b.divisions.get(division.id).spentKes).toBeGreaterThan(0);

    // members share the division run's session; team facts land on the division blackboard
    expect(b.memoryEvents.some((e) => e.sessionId === run.id && e.hireId === members[0]!.id)).toBe(true);
    const divisionRecords = b.memoryRecords.filter((m) => m.namespace === `division/${division.id}`);
    expect(divisionRecords.length).toBeGreaterThan(0);
    expect(divisionRecords.some((m) => m.strategy === "summary")).toBe(true);
  });

  it("review can request a revision (bounded by max rounds)", async () => {
    const { run, job } = setupDivision();
    let leadTurn = 0;
    let firstTaskId = "";
    const fake = new FakeLlmClient({ latencyMs: 0 });
    const llm: LlmClient = {
      name: "lead-script",
      async chat(req) {
        const isLead = req.tools?.some((t) => t.function.name === "delegate");
        if (!isLead || req.purpose) return fake.chat(req);
        leadTurn++;
        const base = { finishReason: "tool_calls", usage: { inputTokens: 500, outputTokens: 50 }, latencyMs: 2, model: req.model };
        const tc = (name: string, args: unknown) => ({ id: `lead_${leadTurn}_${name}`, type: "function" as const, function: { name, arguments: JSON.stringify(args) } });
        if (leadTurn === 1) return { ...base, message: { role: "assistant", content: null, tool_calls: [tc("delegate", { roleKey: "analyst", title: "Desk research", description: "Research SME lending" })] } };
        if (leadTurn === 2) {
          const last = req.messages[req.messages.length - 1]!;
          firstTaskId = JSON.parse(last.content!.slice(last.content!.indexOf("{"), last.content!.lastIndexOf("}") + 1)).taskId;
          return { ...base, message: { role: "assistant", content: null, tool_calls: [tc("review", { taskId: firstTaskId, verdict: "revise", feedback: "Add numbers" })] } };
        }
        if (leadTurn <= 4) return { ...base, message: { role: "assistant", content: null, tool_calls: [tc("review", { taskId: firstTaskId, verdict: "revise", feedback: "More" })] } };
        return { ...base, message: { role: "assistant", content: null, tool_calls: [tc("finish", { result: "# Report\nok" })] } };
      },
    };
    const deps = makeDeps(b, { llm, env: { DIVISION_MAX_REVIEW_ROUNDS: "2" } });
    autoExecute(b, deps);
    await executeDivisionRun(deps, job);
    expect(b.runs.get(run.id)!.status).toBe("succeeded");
    const children = [...b.runs.values()].filter((x) => x.parentRunId === run.id);
    expect(children).toHaveLength(3); // original + 2 revisions, 3rd revise refused
    expect(b.eventsOf(run.id, "delegation").filter((e) => e.data.phase === "reviewed" && e.data.verdict === "revise")).toHaveLength(2);
  });

  it("re-delivered job for a finished division run is a no-op", async () => {
    const { job } = setupDivision();
    const deps = makeDeps(b);
    autoExecute(b, deps);
    await executeDivisionRun(deps, job);
    const n = b.runs.size;
    expect((await executeDivisionRun(deps, job)).status).toBe("succeeded");
    expect(b.runs.size).toBe(n);
  });
});
