/**
 * Report formats for Researcher, Competitor Analyst and Simulator, on OpenCode AND Handsfree (item a). The agents are run through
 * the scripted stand-in CLIs, whose default scenario writes what each agent's prompt asks for; the saved artifacts are then checked by
 * src/agent/report-format.ts against the structure in the prompt. This proves the structure is delivered, saved with the right
 * artifact kind and survives screening; it does NOT prove a real model follows the format (that needs a real run: scripts/real-run.mjs).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { executeAgentTask } from "../src/agent/executor.js";
import { validateCompetitorSummary, validateMarketMap, validateResearcherReport, validateSimulation } from "../src/agent/report-format.js";
import { Backend, makeDeps } from "./harness.js";

let b: Backend;
let work: string;
beforeEach(async () => { b = new Backend(); await b.start(); work = mkdtempSync(join(tmpdir(), "kz-fmt-")); });
afterEach(async () => { await b.stop(); rmSync(work, { recursive: true, force: true }); });

async function run(harness: "opencode" | "handsfree", agent: string, title: string) {
  const hire = b.addHire({ displayName: agent, harness, toolGrants: [], hourlyRateKes: 1200, systemPrompt: `You are ${agent}, a test agent.` } as never);
  const taskId = b.addTask({ hireId: hire.id, title, description: "" });
  const r = b.addRun({ kind: "agent", refId: hire.id, taskId });
  const deps = makeDeps(b, { env: { OPENCODE_BIN: resolve(__dirname, "../bin/fake-opencode.mjs"), HANDSFREE_BIN: resolve(__dirname, "../bin/fake-freehand.mjs"), OPENCODE_WORK_ROOT: work, HANDSFREE_WORK_ROOT: work, OPENCODE_VERSION: "1.19.6", HANDSFREE_VERSION: "0.1.3" } });
  expect((await executeAgentTask(deps, { orgId: b.orgId, runId: r.id, hireId: hire.id, taskId })).status).toBe("finished");
  expect((b.runs.get(r.id)!.output as { harness: string }).harness).toBe(harness);
  return b.artifacts.filter((a) => a.runId === r.id);
}

describe("the validators reject what the prompts forbid", () => {
  it("Researcher: missing sections, unsourced findings, wrong table, citations that do not exist", () => {
    expect(validateResearcherReport("# Answer\nShort.\n")).toEqual(expect.arrayContaining(["Answer does not state overall confidence (high, medium or low)", "missing the Findings section", "missing the Conflicts between sources section", "missing the Method section", "missing the Sources section"]));
    const bad = "# Answer\nIt is so, with **high** confidence.\n\n## Findings\n1. A claim with no link. Confidence: high.\n2. Cites a ghost [9]. Confidence: low.\n\n## Conflicts between sources\n| Claim | Source A |\n|---|---|\n\n## Method\nx\n\n## Sources\n[1] Title, no url or date\n";
    const p = validateResearcherReport(bad);
    expect(p).toEqual(expect.arrayContaining(['finding without a source link: "1. A claim with no link. Confidence: high."', 'conflicts table has no "source b" column', 'conflicts table has no "assessment" column', "finding cites [9] which is not in Sources"]));
    expect(p.some((x) => /source without a URL/.test(x))).toBe(true);
    expect(validateResearcherReport("# Answer\n" + "word ".repeat(130) + " medium confidence\n")).toContain("Answer is 132 words (max 120)");
  });
  it("Competitor map: a cell without source or date, the wrong value, a missing comparison cell", () => {
    expect(validateMarketMap(null)).toEqual(["market map is not an object"]);
    const p = validateMarketMap({ market: "m", asOf: "07/12/2026", axes: { x: { label: "a", low: "l", high: "h" }, y: {} }, companies: [{ name: "A", url: "https://a.example", x: 120, y: 5, segment: "huge", positioning: { value: "v" }, products: [], pricing: { value: "p", source: "https://a.example", retrieved: "2026-12-07" }, funding: { value: "f", source: "https://a.example", retrieved: "2026-12-07" }, news: [] }], features: ["F"], comparison: [{ company: "A", cells: [{ feature: "F", value: "maybe", source: "x", retrieved: "" }] }] });
    expect(p).toEqual(expect.arrayContaining(["asOf is not YYYY-MM-DD", "axes.y.label is missing", "A.x is not a number from 0 to 100".replace("A.x", 'company "A".x'), 'company "A" has an invalid segment', 'company "A".positioning has no source URL', 'company "A".positioning has no retrieval date', "comparison A/F value must be yes, partial, no or unknown", "comparison A/F lacks a source URL or retrieval date"]));
    expect(validateCompetitorSummary("one\ntwo")).toHaveLength(1);
  });
  it("Simulator: assumptions outside their range, unordered cases, no sections, no 'not a forecast'", () => {
    const p = validateSimulation({ question: "q", asOf: "2026-12-07", seed: 1, code: "x", inputs: {}, assumptions: [{ name: "a", kind: "guess", base: 5, low: 6, high: 7 }], results: { draws: 10, worstP10: 3, baseP50: 2, bestP90: 4, probBelowCurrentRevenue: 2, sensitivity: [{ swing: 1 }, { swing: 2 }] } }, "# T\n");
    expect(p).toEqual(expect.arrayContaining(['assumption "a" is neither data nor assumption', 'assumption "a" has base outside its low-high range', 'assumption "a" has no source or reasoning', "fewer than 5,000 draws", "worst (P10), base (P50) and best (P90) are not in order", "the outcome probability is not between 0 and 1", "sensitivity is not ranked from the largest swing", "never says the result is a projection, not a forecast or prediction", "report is missing the Reproduce section"]));
  });
});

describe.each(["opencode", "handsfree"] as const)("structured deliverables on %s", (harness) => {
  it("Researcher: a cited report with answer, numbered findings with confidence, conflicts table, method and sources", async () => {
    const arts = await run(harness, "Researcher", "Cost of mobile money transfers in Kenya");
    const rep = arts.find((a) => a.kind === "report" && /Conflicts between sources/.test(a.content));
    expect(rep, arts.map((a) => a.name).join()).toBeTruthy();
    expect(validateResearcherReport(rep!.content)).toEqual([]);
  });
  it("Competitor Analyst: a market-map artifact of the exact shape (every cell sourced and dated) and a 5-line summary", async () => {
    const arts = await run(harness, "Competitor Analyst", "Map the Kenyan SME lending market");
    const m = arts.find((a) => a.kind === "market-map");
    expect(m, arts.map((a) => `${a.kind}:${a.name}`).join()).toBeTruthy();
    expect(validateMarketMap(JSON.parse(m!.content))).toEqual([]);
    expect(validateCompetitorSummary(arts.find((a) => a.kind === "report")!.content.replace(/^# .*\n/, ""))).toEqual([]);
  });
  it("Simulator: a reproducible simulation artifact (assumptions before results, ordered cases, ranked sensitivity) and the six report sections", async () => {
    const arts = await run(harness, "Simulator", "What if we raise prices by 5%");
    const s = arts.find((a) => a.kind === "simulation");
    expect(s, arts.map((a) => `${a.kind}:${a.name}`).join()).toBeTruthy();
    const rep = arts.find((a) => a.kind === "report")!;
    expect(validateSimulation(JSON.parse(s!.content), rep.content)).toEqual([]);
  });
});
