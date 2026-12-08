/**
 * `opencode run --format json` emits one JSON event per line (verified on 1.19.6):
 *   step_start | tool_use | text | reasoning | step_finish | error
 * tool_use is emitted once the call has completed or failed (state.status completed|error).
 * With `ask` permissions the headless CLI auto-rejects ("The user rejected permission to use this
 * specific tool call.") and ends the loop; that is how an ask is recognised.
 */
import { BRIDGE_PREFIX } from "./config.js";

export type OcEvent =
  | { type: "step_start" }
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool"; id: string; tool: string; status: "completed" | "error" | "other"; input: Record<string, unknown>; output: string; error: string; title: string; metadata: Record<string, unknown>; durationMs: number }
  | { type: "step_finish"; reason: string; inputTokens: number; outputTokens: number; costUsd: number }
  | { type: "error"; message: string }
  | { type: "unknown"; raw: string };

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function parseEventLine(line: string): OcEvent | null {
  const t = line.trim();
  if (!t) return null;
  let j: Record<string, unknown>;
  try { j = rec(JSON.parse(t)); } catch { return { type: "unknown", raw: t.slice(0, 500) }; }
  const part = rec(j.part);
  switch (j.type) {
    case "step_start": return { type: "step_start" };
    case "text": return { type: "text", text: typeof part.text === "string" ? part.text : "" };
    case "reasoning": return { type: "reasoning", text: typeof part.text === "string" ? part.text : "" };
    case "tool_use": {
      const st = rec(part.state);
      const time = rec(st.time);
      const status = st.status === "completed" || st.status === "error" ? st.status : "other";
      return {
        type: "tool", id: String(part.callID ?? part.id ?? ""), tool: String(part.tool ?? ""), status,
        input: rec(st.input), output: typeof st.output === "string" ? st.output : st.output === undefined ? "" : JSON.stringify(st.output),
        error: typeof st.error === "string" ? st.error : "", title: typeof st.title === "string" ? st.title : "", metadata: rec(st.metadata),
        durationMs: Math.max(0, num(time.end) - num(time.start)),
      };
    }
    case "step_finish": {
      const tk = rec(part.tokens); const cache = rec(tk.cache);
      return { type: "step_finish", reason: String(part.reason ?? ""), inputTokens: num(tk.input) + num(cache.read) + num(cache.write), outputTokens: num(tk.output) + num(tk.reasoning), costUsd: num(part.cost) };
    }
    case "error": {
      const e = rec(j.error); const d = rec(e.data);
      return { type: "error", message: String(d.message ?? e.message ?? e.name ?? "OpenCode error").slice(0, 500) };
    }
    default: return { type: "unknown", raw: t.slice(0, 500) };
  }
}

export type ToolClass = "shell" | "file_write" | "file_read" | "web" | "bridge" | "other";
export function classifyTool(tool: string): ToolClass {
  if (tool.startsWith(BRIDGE_PREFIX)) return "bridge";
  if (tool === "bash") return "shell";
  if (["write", "edit", "patch", "multiedit", "apply_patch"].includes(tool)) return "file_write";
  if (["read", "glob", "grep", "list"].includes(tool)) return "file_read";
  if (tool === "webfetch" || tool === "websearch") return "web";
  return "other";
}

export const ASK_REJECTED = /rejected permission/i;
/** An `ask` that headless OpenCode auto-rejected: needs a human decision. */
export const isAskRejection = (e: Extract<OcEvent, { type: "tool" }>) => e.status === "error" && ASK_REJECTED.test(e.error);
/** A deny rule (ours) stopped the call: policy, not a question. */
export const isPolicyDenial = (e: Extract<OcEvent, { type: "tool" }>) => e.status === "error" && /prevents you|specified a rule|denied/i.test(e.error) && !ASK_REJECTED.test(e.error);

/** Permission name + resource for an auto-rejected ask. */
export function askTarget(e: Extract<OcEvent, { type: "tool" }>): { permission: "shell" | "webfetch" | "edit" | "other"; resource: string } {
  if (e.tool === "bash") return { permission: "shell", resource: String(e.input.command ?? "").slice(0, 1000) };
  if (e.tool === "webfetch") return { permission: "webfetch", resource: String(e.input.url ?? "").slice(0, 1000) };
  if (classifyTool(e.tool) === "file_write") return { permission: "edit", resource: String(e.input.filePath ?? e.input.path ?? "").slice(0, 1000) };
  return { permission: "other", resource: e.tool };
}

/** stderr line printed by the CLI for each auto-rejected ask: `permission requested: bash (cmd); auto-rejecting`. */
export function parseAskStderr(chunk: string): Array<{ tool: string; resource: string }> {
  const out: Array<{ tool: string; resource: string }> = [];
  // eslint-disable-next-line no-control-regex
  const clean = chunk.replace(/\u001b\[[0-9;]*m/g, "");
  for (const m of clean.matchAll(/permission requested: (\S+) \((.*)\); auto-rejecting/g)) out.push({ tool: m[1]!, resource: m[2]!.slice(0, 1000) });
  return out;
}
