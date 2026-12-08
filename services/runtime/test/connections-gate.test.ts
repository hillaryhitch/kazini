/** Connect-after-hire gate: a hire whose required connections are missing refuses to work, with no model call. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeAgentTask } from "../src/agent/executor.js";
import type { ChatRequest, ChatResponse, LlmClient } from "../src/llm/types.js";
import { Backend, makeDeps } from "./harness.js";

let b: Backend;
beforeEach(async () => { b = new Backend(); await b.start(); });
afterEach(async () => { await b.stop(); });

function countingLlm() {
  const llm = { calls: 0, async chat(_r: ChatRequest): Promise<ChatResponse> { llm.calls++; throw new Error("the model must not be called"); } };
  return llm as unknown as LlmClient & { calls: number };
}
function setup() {
  const hire = b.addHire({ toolGrants: [{ connector: "gmail", action: "list_messages" }], systemPrompt: "You are Email Manager, a test agent." });
  const taskId = b.addTask({ hireId: hire.id, title: "Triage my inbox", description: "" });
  const run = b.addRun({ kind: "agent", refId: hire.id, taskId });
  return { hire, run, job: { orgId: b.orgId, runId: run.id, hireId: hire.id, taskId } };
}

describe("required connections", () => {
  it("refuses to answer: run.blocked in the trail, no model call, no connector call, run failed with a clear message", async () => {
    b.missingConnections = ["gmail|outlook-mail|imap"];
    const { run, job } = setup();
    const llm = countingLlm();
    const res = await executeAgentTask(makeDeps(b, { llm }), job);
    expect(res.status).toBe("failed");
    expect(llm.calls).toBe(0);
    expect(b.executeCalls).toHaveLength(0);
    const blocked = b.trailOf(run.id, "run.blocked");
    expect(blocked).toHaveLength(1);
    expect(blocked[0].data.missing).toEqual(["gmail|outlook-mail|imap"]);
    expect(b.trailOf(run.id, "llm.request")).toHaveLength(0);
    expect(b.runs.get(run.id)!.error).toMatch(/Needs setup: connect gmail or outlook-mail or imap/);
  });
  it("works normally when nothing is missing", async () => {
    b.missingConnections = [];
    const { job } = setup();
    const res = await executeAgentTask(makeDeps(b), job);
    expect(res.status).not.toBe("failed");
  });
});
