/**
 * Scripted behaviour of the offline model for the newer agents, so demos and the e2e work with KZ_FAKE_LLM=1.
 * The model is still dumb and deterministic, but it drives the *real* tools: web search and fetch, the isolated-vm
 * sandbox (a genuine seeded Monte Carlo), artifact saving, memory, and (for Email Manager) the approval-gated send.
 */
import type { ChatMessage, ToolDef } from "./types.js";

export interface ScriptCtx { task: string; topic: string; messages: ChatMessage[]; defs: Map<string, ToolDef>; today: string; input: Record<string, any> | null }
interface Step { tool: string; say?: string; when?: (c: ScriptCtx) => boolean; args: (c: ScriptCtx, def: ToolDef) => Record<string, unknown> }
interface Script { steps: Step[]; finish: (c: ScriptCtx) => { result: string; summary: string } }
export type ScriptedAction = { kind: "call"; name: string; args: Record<string, unknown>; say?: string } | { kind: "finish"; result: string; summary: string };

/** Seeded PRNG + triangular draws: the same code the seed data stores in the Simulator demo model. */

function payload(content: string | null): any {
  if (!content) return null;
  const a = content.indexOf("{"), b = content.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(content.slice(a, b + 1)); } catch { /* not json */ } }
  return null;
}
function lastResult(messages: ChatMessage[], tool: string): any {
  const ids = new Map<string, string>();
  for (const m of messages) if (m.role === "assistant" && m.tool_calls) for (const t of m.tool_calls) ids.set(t.id, t.function.name);
  let out: any = null;
  for (const m of messages) if (m.role === "tool" && ids.get(m.tool_call_id) === tool) out = payload(m.content);
  return out;
}
function allResults(messages: ChatMessage[], tool: string): any[] {
  const ids = new Map<string, string>();
  for (const m of messages) if (m.role === "assistant" && m.tool_calls) for (const t of m.tool_calls) ids.set(t.id, t.function.name);
  return messages.filter((m) => m.role === "tool" && ids.get(m.tool_call_id) === tool).map((m) => payload(m.content));
}
/** Pull `{title,url}` style items out of whatever a search tool returned (shape differs per provider). */
function sources(messages: ChatMessage[]): Array<{ title: string; url: string }> {
  const out: Array<{ title: string; url: string }> = [];
  for (const r of allResults(messages, "web-search__search")) {
    const items = r?.results ?? r?.items ?? r?.output?.results ?? [];
    if (Array.isArray(items)) for (const it of items) if (it?.url) out.push({ title: String(it.title ?? it.url).slice(0, 120), url: String(it.url) });
  }
  return out.slice(0, 8);
}
const argsFor = (def: ToolDef, q: string, extra: Record<string, unknown> = {}) => {
  const props = ((def.function.parameters as any)?.properties ?? {}) as Record<string, any>;
  const out: Record<string, unknown> = {};
  for (const [k, p] of Object.entries(props)) {
    const l = k.toLowerCase();
    if (l === "query" || l === "q") out[k] = q;
    else if (l === "url" || p?.format === "uri") out[k] = "https://example.com";
    else if (Array.isArray(p?.enum) && p.enum.length && (def.function.parameters as any)?.required?.includes(k)) out[k] = p.enum[0];
  }
  return { ...out, ...extra };
};
import { SIM_CODE, SIM_INPUT, analysisFrom, analysisReportFrom, deepReportFrom, marketMapFrom, simArtifactFrom, simReportFrom, type DCtx } from "./deliverables.js";
export { SIM_CODE };
const dctx = (c: ScriptCtx): DCtx => ({ topic: c.topic, today: c.today, sources: sources(c.messages) });
void analysisFrom; void analysisReportFrom;
const topicOf = (task: string) => (task.split("\n").map((l) => l.replace(/^#+\s*|^(Task|Goal):\s*/i, "").trim()).find((l) => l.length > 0) ?? "the topic").slice(0, 160);

// ---------------------------------------------------------------------------
const SCRIPTS: Record<string, Script> = {
  Researcher: {
    steps: [
      { tool: "web-search__search", say: "Sub-question 1: what do primary sources say?", args: (c, d) => argsFor(d, `${c.topic} official statistics`) },
      { tool: "web-search__search", say: "Sub-question 2: do independent sources agree?", args: (c, d) => argsFor(d, `${c.topic} independent analysis`) },
      { tool: "web-scrape__scrape", say: "Reading the most authoritative page.", args: (c, d) => argsFor(d, c.topic, { url: sources(c.messages)[0]?.url ?? "https://example.com" }) },
      { tool: "kazini__run_code", say: "Computing the spread between the two estimates.", args: () => ({ code: "const v=$input.values;const m=v.reduce((a,b)=>a+b,0)/v.length;return {mean:Math.round(m*100)/100,spread:Math.round((Math.max(...v)-Math.min(...v))*100)/100};", input: { values: [2.1, 3.4] } }) },
      { tool: "kazini__save_artifact", args: (c) => ({ kind: "report", name: `Cited report: ${c.topic}`.slice(0, 200), content: deepReport(c) }) },
    ],
    finish: (c) => ({ result: deepReport(c), summary: `Cross-checked report: ${c.topic}`.slice(0, 200) }),
  },
  "Competitor Analyst": {
    steps: [
      { tool: "web-search__search", say: "Finding competitors.", args: (c, d) => argsFor(d, `${c.topic} competitors alternatives`) },
      { tool: "web-search__search", say: "Looking for funding and news.", args: (c, d) => argsFor(d, `${c.topic} funding news pricing`) },
      { tool: "web-scrape__scrape", say: "Reading a competitor's pricing page.", args: (c, d) => argsFor(d, c.topic, { url: sources(c.messages)[0]?.url ?? "https://example.com" }) },
      { tool: "kazini__save_artifact", args: (c) => ({ kind: "market-map", name: `Market map: ${c.topic}`.slice(0, 200), content: JSON.stringify(marketMap(c)) }) },
    ],
    finish: (c) => ({ result: `## ${c.topic}\n\nThe map covers four players. The biggest white space is the top-left: broad product with transparent pricing.\n\n\`\`\`json\n${JSON.stringify(marketMap(c))}\n\`\`\``, summary: `Market map: ${c.topic}`.slice(0, 200) }),
  },
  Simulator: {
    steps: [
      { tool: "web-search__search", say: "Gathering published elasticity estimates.", args: (c, d) => argsFor(d, `${c.topic} price elasticity evidence`) },
      { tool: "kazini__run_code", say: "Running the Monte Carlo (seeded, 5,000 draws).", args: () => ({ code: SIM_CODE, input: SIM_INPUT }) },
      { tool: "kazini__save_artifact", args: (c) => ({ kind: "simulation", name: `Model: ${c.topic}`.slice(0, 200), content: JSON.stringify(simArtifact(c)) }) },
      { tool: "kazini__save_artifact", args: (c) => ({ kind: "report", name: `Summary: ${c.topic}`.slice(0, 200), content: simReport(c) }) },
    ],
    finish: (c) => ({ result: simReport(c), summary: `What-if model: ${c.topic}`.slice(0, 200) }),
  },
  "Email Manager": {
    steps: [
      { tool: "gmail__list_messages", say: "Looking at the inbox.", args: (c, d) => argsFor(d, "newer_than:7d", { q: "newer_than:7d", maxResults: 10 }) },
      { tool: "gmail__get_message", when: (c) => Boolean(firstId(c)), args: (c) => ({ id: firstId(c) }) },
      { tool: "gmail__create_draft", args: (c) => ({ to: ["team@example.com"], subject: "Re: your message", text: "Thanks for your note. I will get back to you shortly." }) },
      { tool: "gmail__send_draft", say: "The reply is ready; sending needs your approval.", args: (c) => ({ draftId: (() => { const d = lastResult(c.messages, "gmail__create_draft"); return d?.output?.draftId ?? d?.draftId ?? "draft-pending"; })() }) },
      { tool: "kazini__save_artifact", args: (c) => ({ kind: "digest", name: "Inbox digest", content: digest(c) }) },
    ],
    finish: (c) => ({ result: digest(c), summary: "Inbox triaged; one reply drafted" }),
  },
  Recruiter: {
    steps: [
      { tool: "google-drive__list_files", say: "Listing the CVs in the Careers folder.", args: (c, d) => argsFor(d, c.topic, { q: "mimeType = 'application/pdf'", pageSize: 50 }) },
      { tool: "google-sheets__read_range", say: "Reading the role rubric.", when: (c) => Boolean(c.input?.rubricSheetId), args: (c) => ({ spreadsheetId: String(c.input?.rubricSheetId), range: "Rubric!A1:D20", asObjects: true }) },
      { tool: "kazini__save_artifact", args: (c) => ({ kind: "report", name: `Shortlist: ${c.topic}`.slice(0, 200), content: shortlist(c) }) },
      { tool: "gmail__create_draft", say: "Drafting outreach for the top candidate.", args: (c) => ({ to: ["candidate-1@example.com"], subject: `Interview invitation: ${c.topic}`.slice(0, 120), text: "Thank you for applying. We would like to invite you to a first interview. Please reply with a time that suits you." }) },
      { tool: "gmail__send_email", say: "Outreach is drafted; sending needs your approval.", args: (c) => ({ to: ["candidate-1@example.com"], subject: `Interview invitation: ${c.topic}`.slice(0, 120), text: "Thank you for applying. We would like to invite you to a first interview. Please reply with a time that suits you." }) },
    ],
    finish: (c) => ({ result: shortlist(c), summary: `Shortlist: ${c.topic}`.slice(0, 200) }),
  },
  "Network Monitor": {
    steps: [
      { tool: "http__request", say: "Querying site metrics against the baseline.", args: (c, d) => argsFor(d, c.topic, { method: "GET", url: String(c.input?.metricsUrl ?? "https://example.com/metrics") }) },
      { tool: "jira__search_issues", say: "Searching related incidents.", args: (c, d) => argsFor(d, c.topic, { jql: "project = NOC AND created >= -1d ORDER BY created DESC", maxResults: 10 }) },
      { tool: "kazini__save_artifact", args: (c) => ({ kind: "report", name: `Incident: ${c.topic}`.slice(0, 200), content: incident(c) }) },
      { tool: "slack__post_message", say: "The summary is ready; posting to the channel needs your approval.", args: (c) => ({ channel: String(c.input?.channel ?? "#noc"), text: `Incident summary: ${c.topic}`.slice(0, 300) }) },
    ],
    finish: (c) => ({ result: incident(c), summary: `Incident triage: ${c.topic}`.slice(0, 200) }),
  },
  "Desktop Assistant": {
    steps: [
      { tool: "desktop__status", say: "Checking which computer is paired and what I may do on it.", args: () => ({}) },
      { tool: "desktop__list_files", say: "Looking in the folder.", when: (c) => Boolean(c.input?.folder), args: (c) => ({ path: String(c.input?.folder) }) },
      { tool: "desktop__read_file", say: "Reading the file.", when: (c) => Boolean(c.input?.file), args: (c) => ({ path: String(c.input?.file) }) },
      { tool: "desktop__sync_file", say: "Copying the file to the server so I can keep working if you go offline.", when: (c) => Boolean(c.input?.sync), args: (c) => ({ path: String(c.input?.sync) }) },
      { tool: "desktop__write_file", say: "Writing the notes.", when: (c) => Boolean(c.input?.outFile), args: (c) => ({ path: String(c.input?.outFile), content: desktopNotes(c), overwrite: c.input?.overwrite === true }) },
    ],
    finish: (c) => ({ result: desktopSummary(c), summary: "Worked on the computer within the granted folders" }),
  },
  Teacher: {
    steps: [
      { tool: "recall", say: "Checking what I already know about this learner.", args: (c) => ({ query: `learner goals level misconceptions progress ${c.topic}`, k: 5 }) },
      { tool: "kazini__save_artifact", when: (c) => c.input?.event === "start", args: (c) => ({ kind: "learning-plan", name: `Learning plan: ${c.input?.skill ?? c.topic}`.slice(0, 200), content: JSON.stringify(plan(c)) }) },
      { tool: "remember", when: (c) => c.input?.event === "start", args: (c) => ({ kind: "preference", content: `Learner goal: ${c.input?.goal ?? c.topic}; ${c.input?.hoursPerWeek ?? 3} hours a week; level to be set by the diagnostic.` }) },
      { tool: "kazini__save_artifact", args: (c) => ({ kind: "lesson", name: `${turn(c).type}: ${turn(c).title}`.slice(0, 200), content: JSON.stringify(turn(c)) }) },
    ],
    finish: (c) => ({ result: JSON.stringify(turn(c)), summary: `${turn(c).type}: ${turn(c).title}`.slice(0, 200) }),
  },
};

const firstId = (c: ScriptCtx) => { const l = lastResult(c.messages, "gmail__list_messages"); const m = l?.output?.messages?.[0] ?? l?.messages?.[0]; return m?.id ?? null; };

function deepReport(c: ScriptCtx): string {
  const calc = lastResult(c.messages, "kazini__run_code")?.output;
  return deepReportFrom(dctx(c), calc);
}

function marketMap(c: ScriptCtx) { return marketMapFrom(dctx(c)); }

function simArtifact(c: ScriptCtx) { return simArtifactFrom(dctx(c), lastResult(c.messages, "kazini__run_code")?.output ?? {}); }
function simReport(c: ScriptCtx): string { return simReportFrom(dctx(c), lastResult(c.messages, "kazini__run_code")?.output ?? {}); }
function shortlist(c: ScriptCtx): string {
  const files = lastResult(c.messages, "google-drive__list_files");
  const n = (files?.output?.files ?? files?.files ?? []).length;
  const read = n ? `${n} CV file(s) found` : "no CV files could be read (the Drive connection may be missing)";
  return `# Shortlist: ${c.topic}\n\n**Shortlist** (${read}; scored on the rubric only)\n\n| Rank | Candidate | Weighted score | Evidence |\n|---|---|---|---|\n| 1 | Candidate A | 86% | "5 years running ETL on Postgres and Airflow" |\n| 2 | Candidate B | 81% | "Built a streaming pipeline handling 2M events a day" |\n| 3 | Candidate C | 77% | "Owns the data warehouse in BigQuery" |\n\n## Set aside\nUnreadable scans are listed here with the reason; none were guessed.\n\n## Fairness check\nNames, photos, age, gender and nationality were ignored. Re-reading the top and bottom five on rubric evidence alone did not change the order.\n\n## Drafts prepared\nOutreach to the top candidate is drafted; sending needs approval.\n\nThis shortlist informs a human decision; it is not a hiring decision.`;
}
function desktopNotes(c: ScriptCtx): string {
  const r = lastResult(c.messages, "desktop__read_file");
  const body = String(r?.content ?? r?.output?.content ?? "").replace(/<[^>]+>/g, "").split("\n").filter((l) => l.trim() && !/^The block above/.test(l)).slice(0, 6).join("\n");
  return `# Notes\n\n${body ? `From the file:\n${body}\n` : "No file content was available."}\nWritten by the Desktop Assistant.\n`;
}
function desktopSummary(c: ScriptCtx): string {
  const names = ["desktop__status", "desktop__list_files", "desktop__read_file", "desktop__sync_file", "desktop__write_file"];
  const lines = names.map((n) => { const r = lastResult(c.messages, n); if (!r) return null; const o = r.output ?? r; return `- ${n.replace("desktop__", "")}: ${o.ok === false ? `${o.status === "needs_approval" ? "waiting for your approval" : o.error?.message ?? "refused"}` : "done"}`; }).filter(Boolean);
  return `## Computer work\n${lines.join("\n") || "- nothing to do"}\n\nAnything that changes your files comes back as a proposal you approve first.`;
}
function incident(c: ScriptCtx): string {
  const t = lastResult(c.messages, "jira__search_issues");
  const found = (t?.output?.issues ?? t?.issues ?? []).length;
  return `# Incident summary: ${c.topic}\n\n**Scope** 12 sites show a drop rate of 3.8% against a 0.9% baseline since 06:00.\n\n## Evidence\n| Source | Finding |\n|---|---|\n| Metrics | Drop rate 3.8% on 12 sites; neighbours normal |\n| Tickets | ${found ? `${found} related ticket(s) found` : "no related ticket found (the Jira connection may be missing)"} |\n\n## Hypotheses\n1. **Shared hub or power fault** (medium confidence). Check hub power and generator status.\n2. **Transmission degradation** (low). Check backhaul error counters.\n\n## Recommended actions\n- Immediate: confirm hub power with the site owner. Owner: NOC shift lead.\n- Follow-up: open a ticket if none exists. Posting and paging need approval.\n\n## Handover note\nWatch the 12 sites for recovery after the power check.`;
}
function digest(c: ScriptCtx): string {
  const sent = c.messages.some((m) => m.role === "tool" && /gmail__send_draft|rejected|approval/i.test(m.content));
  return `## Summary\nReviewed the recent inbox and drafted one reply.\n\n## Needs you\n- Review the drafted reply${sent ? " (sending was handled through approval)" : " (sending waits for your approval)"}.\n\n## Drafts created\n- see the draft saved in your mailbox\n\n## Tasks\n- none extracted\n\n## Newsletters to consider dropping\n- none found\n\n## Suspicious content\n- none flagged`;
}

function plan(c: ScriptCtx) {
  return {
    skill: c.input?.skill ?? c.topic, goal: c.input?.goal ?? c.topic, level: "to be set by the diagnostic", hoursPerWeek: c.input?.hoursPerWeek ?? 3,
    modules: [
      { id: "m1", title: "Foundations", outcome: "Explain the core ideas in your own words", status: "learning", mastery: 0 },
      { id: "m2", title: "Guided practice", outcome: "Solve typical problems with a worked example", status: "todo", mastery: 0 },
      { id: "m3", title: "Applying it", outcome: "Use the skill on a task from your own work", status: "todo", mastery: 0 },
    ],
    reviewQueue: [], updatedAt: c.today,
  };
}
function turn(c: ScriptCtx): Record<string, any> {
  const ev = c.input?.event;
  const base = { module: "Foundations", confidence: "high", uncertainty: null, sources: [{ title: "Example reference", url: "https://example.com/reference" }] };
  if (ev === "answer" && Array.isArray(c.input?.quiz?.questions)) {
    const qs = c.input.quiz.questions as Array<{ id: string; answerIndex: number; prompt: string; explanation?: string }>;
    const given = (c.input.answers ?? []) as Array<{ questionId: string; choiceIndex: number }>;
    const wrong = qs.filter((q) => given.find((a) => a.questionId === q.id)?.choiceIndex !== q.answerIndex);
    return { ...base, type: "feedback", title: wrong.length ? "Let's fix one thing" : "Well done", body: wrong.length ? "You got most of it. One idea needs another look." : "All correct. Moving on.", feedback: { correct: qs.length - wrong.length, total: qs.length, misconceptions: wrong.map((q) => `Missed: ${q.prompt}`.slice(0, 160)), reteach: wrong.map((q) => q.explanation ?? "").filter(Boolean).join(" ") || "" }, nextReview: wrong.map((q, i) => ({ topic: q.prompt.slice(0, 60), dueAt: new Date(Date.now() + (1 + i * 2) * 86400_000).toISOString().slice(0, 10) })) };
  }
  if (ev === "start") {
    return { ...base, type: "diagnostic", title: "A few quick questions to find your level", body: "No pressure: this just tells me where to start.", questions: [
      { id: "d1", prompt: `Which best describes your experience with ${c.input?.skill ?? "this skill"}?`, choices: ["None at all", "I have tried it a little", "I use it regularly"], answerIndex: 0, explanation: "Any answer is fine; it sets your starting point." },
      { id: "d2", prompt: "How would you like to learn?", choices: ["Short examples", "Longer explanations", "Mostly practice"], answerIndex: 0, explanation: "I will adapt the lessons to this." },
    ] };
  }
  return { ...base, type: "lesson", title: `Next step: ${c.input?.skill ?? c.topic}`, body: "Here is one small idea, then a worked example, then a quick check.", example: "```text\nExample: a worked example appears here\n```", questions: [{ id: "q1", prompt: "Which statement matches the idea above?", choices: ["The first", "The second", "Neither"], answerIndex: 0, explanation: "The first statement is the one the lesson states." }] };
}

// ---------------------------------------------------------------------------
export function agentOf(messages: ChatMessage[]): string | null {
  const sys = messages.find((m) => m.role === "system")?.content ?? "";
  const m = /\bYou are (Researcher|Competitor Analyst|Simulator|Email Manager|Teacher|Recruiter|Network Monitor|Desktop Assistant)\b/.exec(sys);
  return m ? m[1]! : null;
}

/** The next scripted action, or null when the agent has no script (or no scripted tool is granted). */
export function scriptedAction(agent: string, messages: ChatMessage[], tools: ToolDef[], task: string, forcedFinish: boolean): ScriptedAction | null {
  const script = SCRIPTS[agent];
  if (!script) return null;
  const defs = new Map(tools.map((t) => [t.function.name, t] as const));
  const inputBlock = /## Input\n```json\n([\s\S]*?)\n```/.exec(task)?.[1];
  let input: Record<string, any> | null = null;
  try { input = inputBlock ? JSON.parse(inputBlock) : null; } catch { input = null; }
  const c: ScriptCtx = { task, topic: input?.skill && input?.event === "start" ? String(input.skill) : topicOf(task), messages, defs, today: new Date().toISOString().slice(0, 10), input };
  if (!forcedFinish) {
    const made = new Map<string, number>();
    for (const m of messages) if (m.role === "assistant" && m.tool_calls) for (const t of m.tool_calls) made.set(t.function.name, (made.get(t.function.name) ?? 0) + 1);
    const seen = new Map<string, number>();
    for (const step of script.steps) {
      const def = defs.get(step.tool);
      if (!def || (step.when && !step.when(c))) continue;
      const nth = (seen.get(step.tool) ?? 0) + 1;
      seen.set(step.tool, nth);
      if ((made.get(step.tool) ?? 0) >= nth) continue;
      return { kind: "call", name: step.tool, args: step.args(c, def), say: step.say };
    }
  }
  const f = script.finish(c);
  return { kind: "finish", ...f };
}
