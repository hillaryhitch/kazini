/** Freehand `--json` stdout events, the live journal (per-call token usage) and the call trace export. */
import { open, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export type HfEvent =
  | { type: "session"; id: string; path: string; version: string }
  | { type: "model_call"; turn: number }
  | { type: "tool_start"; name: string; args: Record<string, unknown> }
  | { type: "tool_end"; name: string; result: string }
  | { type: "text"; delta: string }
  | { type: "result"; status: string; summary: string; usage: { modelCalls: number; toolCalls: number; inputTokens: number; outputTokens: number; costUsd: number } }
  | { type: "other"; raw: string };

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function parseEventLine(line: string): HfEvent | null {
  const t = line.trim();
  if (!t.startsWith("{")) return null;
  let o: Record<string, unknown>;
  try { o = JSON.parse(t) as Record<string, unknown>; } catch { return null; }
  switch (o.type) {
    case "session": return { type: "session", id: String(o.id ?? ""), path: String(o.path ?? ""), version: String(o.version ?? "") };
    case "model_call": return { type: "model_call", turn: num(o.turn) };
    case "tool_start": return { type: "tool_start", name: String(o.name ?? ""), args: o.args && typeof o.args === "object" ? (o.args as Record<string, unknown>) : {} };
    case "tool_end": return { type: "tool_end", name: String(o.name ?? ""), result: String(o.result ?? "") };
    case "text": return { type: "text", delta: String(o.delta ?? "") };
    case "result": {
      const u = (o.usage ?? {}) as Record<string, unknown>;
      return { type: "result", status: String(o.status ?? ""), summary: String(o.summary ?? ""), usage: { modelCalls: num(u.model_calls), toolCalls: num(u.tool_calls), inputTokens: num(u.input_tokens), outputTokens: num(u.output_tokens), costUsd: num(u.cost_usd) } };
    }
    default: return { type: "other", raw: t.slice(0, 500) };
  }
}

/** A budget-exhausted answer from the gateway (LiteLLM: "Budget has been exceeded"; 400/429 with `budget`) ends the run with an error summary. */
export const isBudgetError = (s: string): boolean => /budget[^.\n]{0,40}(exceed|exhaust)|exceeded[^.\n]{0,40}budget|max_budget|ExceededBudget/i.test(s);

export interface ModelCall { turn: number; model: string; inputTokens: number; outputTokens: number; costUsd: number; status: string }

/** Follows `<session>/log/journal.jsonl`: one `model_call` record per request with exact token counts (observed). */
export class JournalTail {
  private offset = 0;
  private rest = "";
  private timer: NodeJS.Timeout | null = null;
  private busy: Promise<void> = Promise.resolve();
  constructor(private path: string, private onCall: (c: ModelCall) => void, private everyMs = 400) {}
  start() { this.timer = setInterval(() => { this.busy = this.busy.then(() => this.read()); }, this.everyMs); this.timer.unref(); }
  private async read() {
    let fh;
    try {
      fh = await open(this.path, "r");
      const st = await fh.stat();
      if (st.size <= this.offset) return;
      const buf = Buffer.alloc(Math.min(st.size - this.offset, 1024 * 1024));
      const { bytesRead } = await fh.read(buf, 0, buf.length, this.offset);
      this.offset += bytesRead;
      this.rest += buf.subarray(0, bytesRead).toString("utf8");
      let i: number;
      while ((i = this.rest.indexOf("\n")) >= 0) {
        const line = this.rest.slice(0, i); this.rest = this.rest.slice(i + 1);
        try {
          const o = JSON.parse(line) as Record<string, unknown>;
          if (o.kind === "model_call") this.onCall({ turn: num(o.turn), model: String(o.model ?? ""), inputTokens: num(o.input_tokens), outputTokens: num(o.output_tokens), costUsd: num(o.cost_usd), status: String(o.status ?? "") });
        } catch { /* partial or foreign line */ }
      }
    } catch { /* file not there yet */ } finally { await fh?.close().catch(() => undefined); }
  }
  async stop() { if (this.timer) clearInterval(this.timer); this.timer = null; this.busy = this.busy.then(() => this.read()); await this.busy; }
}

export interface TraceExport { requests: number; responses: number; failures: number; bytes: number; statuses: Record<string, number>; summary: Array<Record<string, unknown>>; journal: string }

/**
 * Reads `$FREEHAND_HOME/trace/<id>/requests.jsonl` (the model call trace) and the session journal so the run's trail keeps
 * them after the directory is deleted. Metadata only for requests/responses (prompts are already in the trail's context record).
 */
export async function exportTrace(home: string, maxJournalBytes = 200_000): Promise<TraceExport> {
  const out: TraceExport = { requests: 0, responses: 0, failures: 0, bytes: 0, statuses: {}, summary: [], journal: "" };
  try {
    for (const d of await readdir(join(home, "trace"))) {
      let text = "";
      try { text = await readFile(join(home, "trace", d, "requests.jsonl"), "utf8"); } catch { continue; }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let o: Record<string, unknown>;
        try { o = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (o.kind === "request") { out.requests++; out.bytes += num(o.bytes); if (out.summary.length < 200) out.summary.push({ n: o.n, kind: "request", turn: o.turn, items: o.items, bytes: o.bytes, sha: o.sha }); }
        else if (o.kind === "response") {
          out.responses++; if (o.ok === false) out.failures++;
          const s = String(o.status ?? ""); out.statuses[s] = (out.statuses[s] ?? 0) + 1;
          if (out.summary.length < 200) out.summary.push({ n: o.n, kind: "response", ok: o.ok, status: o.status, latencyS: o.latency_s, usage: o.usage ?? null, error: typeof o.error === "string" ? o.error.slice(0, 300) : undefined });
        }
      }
    }
  } catch { /* no trace directory */ }
  try {
    for (const d of await readdir(join(home, "sessions"))) {
      const p = join(home, "sessions", d, "log", "journal.jsonl");
      try { if ((await stat(p)).size) out.journal += (await readFile(p, "utf8")).slice(0, maxJournalBytes - out.journal.length); } catch { /* none */ }
    }
  } catch { /* no sessions */ }
  return out;
}
