/**
 * Deterministic offline LLM. It does not try to be clever; it drives the *real* runtime paths:
 *  - division lead (has `delegate`): delegates one task per member role, then finishes with a markdown report;
 *  - agent with granted tools: calls the first low-risk tool once, then the first high-risk tool once
 *    (which triggers the approval flow unless auto-approved), then finishes with a result built from the task;
 *  - no tools: finishes straight away.
 * Usage numbers approximate real tokenisation (~4 chars/token) so metering and budgets behave realistically.
 */
import { sleep } from "../util.js";
import { agentOf, scriptedAction } from "./fake-scripts.js";
import type { ChatMessage, ChatRequest, ChatResponse, LlmClient, ToolCall, ToolDef } from "./types.js";

export const HIGH_RISK_MARKER = "[risk: high";
const BUILTINS = new Set(["finish", "ask_human", "delegate", "review", "recall", "remember"]);

export class FakeLlmClient implements LlmClient {
  readonly name = "fake";
  private counter = 0;

  constructor(private readonly opts: { latencyMs?: number } = {}) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const started = performance.now();
    if (this.opts.latencyMs) await sleep(this.opts.latencyMs, req.signal);
    const message = this.decide(req);
    const promptChars =
      req.messages.reduce((n, m) => n + (m.content?.length ?? 0) + ("tool_calls" in m && m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0) +
      (req.tools ? JSON.stringify(req.tools).length : 0);
    const outChars = (message.content?.length ?? 0) + (message.tool_calls ? JSON.stringify(message.tool_calls).length : 0);
    return {
      message,
      finishReason: message.tool_calls ? "tool_calls" : "stop",
      usage: { inputTokens: Math.ceil(promptChars / 4) + 8, outputTokens: Math.ceil(outChars / 4) + 12 },
      latencyMs: Math.max(1, Math.round(performance.now() - started)),
      model: `${req.model}`,
    };
  }

  private nextId(): string {
    this.counter += 1;
    return `call_fake_${this.counter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  private decide(req: ChatRequest): ChatResponse["message"] {
    if (req.purpose === "compaction") return { role: "assistant", content: fakeSummary(req.messages) };
    if (req.purpose === "memory_extraction") return { role: "assistant", content: JSON.stringify(fakeExtraction(req.messages)) };
    const tools = req.tools ?? [];
    const has = (n: string) => tools.some((t) => t.function.name === n);
    const forcedFinish = typeof req.toolChoice === "object" && req.toolChoice.function.name === "finish";
    const task = firstUser(req.messages);
    const called = calledToolNames(req.messages);

    if (has("delegate")) {
      if (!forcedFinish && !called.has("delegate")) return this.delegateAll(tools, task);
      return this.call("finish", { result: leadReport(task, req.messages), summary: `Division completed: ${headline(task)}` });
    }

    const agent = agentOf(req.messages);
    if (agent) {
      const sc = scriptedAction(agent, req.messages, tools, task, forcedFinish);
      if (sc?.kind === "call") return this.call(sc.name, sc.args, sc.say ?? null);
      if (sc?.kind === "finish") return has("finish") ? this.call("finish", { result: sc.result, summary: sc.summary }) : { role: "assistant", content: sc.result };
    }

    if (!forcedFinish) {
      const granted = tools.filter((t) => !BUILTINS.has(t.function.name));
      const low = granted.find((t) => !t.function.description.includes(HIGH_RISK_MARKER));
      const high = granted.find((t) => t.function.description.includes(HIGH_RISK_MARKER));
      if (low && !called.has(low.function.name)) {
        return this.call(low.function.name, argsFromSchema(low.function.parameters, task), `I'll start by using ${low.function.name}.`);
      }
      if (high && !called.has(high.function.name)) {
        return this.call(high.function.name, argsFromSchema(high.function.parameters, task), `Next I need ${high.function.name}.`);
      }
    }
    if (has("recall") && !called.has("recall") && !forcedFinish && /\b(recall|remember|previous|last time)\b/i.test(task)) {
      return this.call("recall", { query: headline(task, 200), k: 5 });
    }
    if (!has("finish")) return { role: "assistant", content: agentResult(task, req.messages) };
    return this.call("finish", { result: agentResult(task, req.messages), summary: `Completed: ${headline(task)}` });
  }

  private call(name: string, args: Record<string, unknown>, content: string | null = null): ChatResponse["message"] {
    const tc: ToolCall = { id: this.nextId(), type: "function", function: { name, arguments: JSON.stringify(args) } };
    return { role: "assistant", content, tool_calls: [tc] };
  }

  private delegateAll(tools: ToolDef[], task: string): ChatResponse["message"] {
    const def = tools.find((t) => t.function.name === "delegate")!;
    const props = (def.function.parameters as { properties?: Record<string, { enum?: unknown[] }> }).properties ?? {};
    const roles = (props.roleKey?.enum ?? []).map(String);
    const goal = headline(task, 300);
    const calls: ToolCall[] = roles.map((roleKey) => ({
      id: this.nextId(),
      type: "function",
      function: {
        name: "delegate",
        arguments: JSON.stringify({
          roleKey,
          title: `${titleCase(roleKey)} workstream`,
          description: `Division goal: ${goal}\n\nAs the ${roleKey} specialist, produce your contribution towards this goal. Be concrete, list key findings and recommendations.`,
        }),
      },
    }));
    if (calls.length === 0) return this.call("finish", { result: leadReport(task, []), summary: "No members to delegate to." });
    return { role: "assistant", content: `Delegating ${calls.length} workstreams to the team.`, tool_calls: calls };
  }
}

function firstUser(messages: ChatMessage[]): string {
  const m = messages.find((x) => x.role === "user");
  return (m?.content ?? "").trim();
}

function calledToolNames(messages: ChatMessage[]): Set<string> {
  const s = new Set<string>();
  for (const m of messages) if (m.role === "assistant" && m.tool_calls) for (const t of m.tool_calls) s.add(t.function.name);
  return s;
}

function headline(task: string, max = 120): string {
  const line = task.split("\n").map((l) => l.replace(/^#+\s*|^(Task|Goal):\s*/i, "").trim()).find((l) => l.length > 0) ?? "the task";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function titleCase(s: string): string {
  return s.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Pull the JSON payload out of a (possibly wrapped) tool message. */
function toolPayload(content: string): unknown {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(content.slice(start, end + 1));
    } catch {
      /* fallthrough */
    }
  }
  return content;
}

function toolFindings(messages: ChatMessage[]): string[] {
  const names = new Map<string, string>();
  for (const m of messages) if (m.role === "assistant" && m.tool_calls) for (const t of m.tool_calls) names.set(t.id, t.function.name);
  const out: string[] = [];
  for (const m of messages) {
    if (m.role !== "tool") continue;
    const name = names.get(m.tool_call_id) ?? "tool";
    const p = toolPayload(m.content);
    const text = typeof p === "string" ? p : JSON.stringify(p);
    out.push(`- **${name}**: ${text.replace(/\s+/g, " ").slice(0, 240)}`);
  }
  return out;
}

function agentResult(task: string, messages: ChatMessage[]): string {
  const findings = toolFindings(messages);
  return [
    `## ${headline(task)}`,
    "",
    "### Summary",
    `I worked through the request: "${headline(task, 200)}". Below are the findings and the recommended next steps.`,
    "",
    "### Evidence",
    ...(findings.length ? findings : ["- No external tools were needed; this is based on the task brief."]),
    "",
    "### Recommendations",
    "1. Validate the key assumptions with the owning team.",
    "2. Track the agreed metrics weekly and revisit in 30 days.",
    "3. Escalate blockers early through the division lead.",
  ].join("\n");
}

function leadReport(task: string, messages: ChatMessage[]): string {
  const sections: string[] = [];
  for (const m of messages) {
    if (m.role !== "tool") continue;
    const p = toolPayload(m.content) as { roleKey?: string; status?: string; result?: unknown } | string;
    if (typeof p === "object" && p && p.roleKey) {
      const res = typeof p.result === "string" ? p.result : JSON.stringify(p.result ?? p.status ?? "");
      sections.push(`### ${titleCase(p.roleKey)} (${p.status ?? "done"})`, "", res.slice(0, 1500), "");
    }
  }
  return [
    "# Division report",
    "",
    "## Goal",
    headline(task, 400),
    "",
    "## Contributions",
    "",
    ...(sections.length ? sections : ["No member contributions were received.", ""]),
    "## Synthesis",
    `The team covered ${sections.length / 4} workstream(s). Findings are consistent and point to a phased rollout with clear owners.`,
    "",
    "## Next steps",
    "- Approve the recommended plan.",
    "- Assign owners and a review date.",
  ].join("\n");
}

/** Build plausible arguments for a JSON schema from the task text. */
export function argsFromSchema(schema: Record<string, unknown>, task: string): Record<string, unknown> {
  const props = (schema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(schema?.required) ? (schema.required as string[]) : Object.keys(props).slice(0, 3));
  const out: Record<string, unknown> = {};
  for (const [key, p] of Object.entries(props)) {
    if (!required.has(key)) continue;
    out[key] = valueFor(key, p, task, 0);
  }
  return out;
}

function valueFor(key: string, p: Record<string, unknown>, task: string, depth: number): unknown {
  if (Array.isArray(p.enum) && p.enum.length) return p.enum[0];
  if (p.default !== undefined) return p.default;
  const type = Array.isArray(p.type) ? p.type[0] : p.type;
  const k = key.toLowerCase();
  switch (type) {
    case "integer":
    case "number":
      return typeof p.minimum === "number" ? p.minimum : k.includes("limit") || k.includes("count") ? 5 : 1;
    case "boolean":
      return false;
    case "array":
      return depth > 2 ? [] : [valueFor(key, (p.items ?? { type: "string" }) as Record<string, unknown>, task, depth + 1)];
    case "object":
      return depth > 2 ? {} : argsFromSchema(p, task);
    default: {
      if (p.format === "uri" || k.includes("url")) return "https://example.com";
      if (p.format === "email" || k.includes("email") || k === "to") return "team@example.com";
      if (k.includes("phone")) return "+254700000000";
      if (k.includes("channel")) return "#general";
      return headline(task, 200);
    }
  }
}

/** Deterministic structured summary for compaction requests. */
function fakeSummary(messages: ChatMessage[]): string {
  const transcript = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
  const goalLine = /Task:\s*(.+)/.exec(transcript)?.[1]?.trim() ?? "Continue the assigned task.";
  const callIds = [...new Set([...transcript.matchAll(/tool result for (\S+)/g)].map((m) => m[1]!))];
  const calls = [...transcript.matchAll(/-> tool_call (\S+): ([a-zA-Z0-9_-]+)\(/g)].map((m) => `${m[2]} (${m[1]})`);
  const hadSummary = transcript.includes("[Context summary");
  return [
    "## Goal",
    goalLine,
    "## Progress so far",
    `${hadSummary ? "Carried forward an earlier summary. " : ""}Completed ${calls.length} tool call(s): ${calls.join(", ") || "none"}.`,
    "## Decisions made",
    "- Proceed with the plan from the task brief.",
    "## Facts learned (with sources)",
    ...(callIds.length ? callIds.map((id) => `- Result recorded from tool_call ${id} (unverified).`) : ["- (none)"]),
    "## Open questions",
    "- (none)",
    "## Next steps",
    "- Continue the task and call finish with the result.",
    "## Tool results referenced (by event id)",
    ...(callIds.length ? callIds.map((id) => `- ${id}`) : ["- (none)"]),
  ].join("\n");
}

/** Deterministic memories for extraction requests (sensible, schema-valid). */
function fakeExtraction(messages: ChatMessage[]): { memories: Array<Record<string, unknown>> } {
  const text = messages.find((m) => m.role === "user")?.content ?? "";
  const task = /TASK:\n([\s\S]*?)\n\nRESULT:/.exec(text)?.[1]?.trim() ?? "";
  const transcript = text.split("TRANSCRIPT")[1] ?? "";
  const title = headline(task, 160);
  const tools = [...new Set([...transcript.matchAll(/-> tool_call \S+: ([a-zA-Z0-9_-]+)\(/g)].map((m) => m[1]!))];
  const usedTools = tools.filter((t) => !BUILTINS.has(t) && t !== "recall" && t !== "remember");
  const memories: Array<Record<string, unknown>> = [
    { strategy: "summary", content: `Completed task "${title}"${usedTools.length ? ` using ${usedTools.join(", ")}` : ""}; delivered a structured result with recommendations.`, importance: 0.5, confidence: 0.9, fromToolOutput: false },
  ];
  const pref = task.split(/(?<=[.!?])\s+|\n/).find((s) => /\b(prefer|prefers|please keep|keep it|always|under \d+ words|in bullet|format)\b/i.test(s));
  if (pref) memories.push({ strategy: "preference", content: `Requester preference: ${pref.trim().slice(0, 300)}`, importance: 0.7, confidence: 0.8, fromToolOutput: false });
  if (usedTools.length) {
    memories.push({ strategy: "semantic", content: `Relevant data for "${title}" is available via ${usedTools[0]}.`, importance: 0.6, confidence: 0.7, fromToolOutput: true });
    memories.push({ strategy: "episodic", content: `For tasks like "${title}", start with ${usedTools[0]}${usedTools.length > 1 ? ` and expect ${usedTools.slice(1).join(", ")} to need approval` : ""}.`, importance: 0.5, confidence: 0.7, fromToolOutput: false });
  } else {
    memories.push({ strategy: "episodic", content: `Tasks like "${title}" can be completed from the brief without external tools.`, importance: 0.4, confidence: 0.6, fromToolOutput: false });
  }
  return { memories };
}
