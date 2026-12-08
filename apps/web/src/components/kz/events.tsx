"use client";
import Link from "next/link";
import { useState } from "react";
import {
  AlertOctagon, ArrowRightLeft, Brain, CheckCircle2, ChevronRight, CircleDot, Layers, MessageSquareText, Play,
  ShieldAlert, ShieldCheck, ShieldX, Sparkles, Square, Wrench, CornerDownRight, Archive, Lock,
} from "lucide-react";
import type { RunEventRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { compact, duration, num, timeOnly, usd } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { STRATEGY_META } from "./memory-meta";

type D = Record<string, unknown>;
const s = (v: unknown) => (v == null ? "" : String(v));

const TYPE_STYLE: Record<string, { icon: typeof Play; tone: string }> = {
  log: { icon: CircleDot, tone: "text-fg-subtle bg-surface-2" },
  llm_call: { icon: Sparkles, tone: "text-accent-text bg-accent-soft" },
  tool_call: { icon: Wrench, tone: "text-info bg-info-soft" },
  tool_result: { icon: CornerDownRight, tone: "text-info bg-info-soft" },
  delegation: { icon: ArrowRightLeft, tone: "text-accent-text bg-accent-soft" },
  approval_requested: { icon: ShieldAlert, tone: "text-warning bg-warning-soft" },
  approval_resolved: { icon: ShieldCheck, tone: "text-success bg-success-soft" },
  node_started: { icon: Play, tone: "text-fg-subtle bg-surface-2" },
  node_finished: { icon: CheckCircle2, tone: "text-success bg-success-soft" },
  error: { icon: AlertOctagon, tone: "text-danger bg-danger-soft" },
  message: { icon: MessageSquareText, tone: "text-fg-muted bg-surface-2" },
  memory_retrieved: { icon: Brain, tone: "text-accent-text bg-accent-soft" },
  memory_compacted: { icon: Layers, tone: "text-accent-text bg-accent-soft" },
  memory_written: { icon: Archive, tone: "text-accent-text bg-accent-soft" },
};

function Preview({ value }: { value: unknown }) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const clipped = text.length > 1600 ? text.slice(0, 1600) + "\n…" : text;
  return <pre className="mt-2 max-h-56 overflow-auto rounded-md border border-border bg-surface-2 px-3 py-2 font-mono text-[11.5px] leading-[18px] text-fg-muted scrollbar-thin">{clipped}</pre>;
}

function title(e: RunEventRecord): { head: React.ReactNode; body?: React.ReactNode; detail?: unknown; meta?: React.ReactNode } {
  const d = e.data as D;
  const who = s(d.hireName || d.fromName || d.from);
  switch (e.type) {
    case "log": return { head: <span className={d.level === "warn" ? "text-warning" : "text-fg-muted"}>{s(d.message)}</span> };
    case "llm_call": return {
      head: <>Model call{who ? <> by <b className="font-medium text-fg">{who}</b></> : null}</>,
      body: d.preview ? <span className="text-fg-subtle">{s(d.preview)}</span> : undefined,
      meta: <span className="tnum">{compact(Number(d.inputTokens ?? 0))} in · {compact(Number(d.outputTokens ?? 0))} out · {usd(Number(d.costUsd ?? 0))}{d.latencyMs ? ` · ${duration(Number(d.latencyMs))}` : ""}</span>,
    };
    case "tool_call": return { head: <>{who ? <b className="font-medium text-fg">{who} </b> : null}called <code className="rounded bg-surface-2 px-1 font-mono text-[12px] text-fg">{s(d.tool)}</code></>, detail: d.input };
    case "tool_result": return { head: <>{d.ok === false ? <span className="text-danger">Tool failed</span> : "Tool returned"}{who ? <> to <b className="font-medium text-fg">{who}</b></> : null}</>, detail: d.output ?? d.error, meta: d.durationMs ? <span className="tnum">{duration(Number(d.durationMs))}</span> : undefined };
    case "delegation":
      if (d.phase === "completed") return { head: <><b className="font-medium text-fg capitalize">{s(d.toName)}</b> {d.status === "succeeded" ? "handed back their work" : <span className="text-danger">couldn&apos;t finish ({s(d.status)})</span>}</>, detail: d.resultPreview, meta: d.childRunId ? <Link className="text-accent-text hover:underline" href={`/runs/${s(d.childRunId)}`}>Open run</Link> : undefined };
      return { head: <><b className="font-medium text-fg">{s(d.fromName)}</b> delegated to <b className="font-medium text-fg">{s(d.toName)}</b></>, body: <span className="text-fg-muted">{s(d.title)}</span>, meta: d.childRunId ? <Link className="text-accent-text hover:underline" href={`/runs/${s(d.childRunId)}`}>Open run</Link> : undefined };
    case "approval_requested": return { head: <><span className="font-medium text-warning">Approval requested</span>{who ? <> by <b className="font-medium text-fg">{who}</b></> : null}{d.connector ? <> for <code className="rounded bg-surface-2 px-1 font-mono text-[12px] text-fg">{s(d.connector)}.{s(d.action)}</code></> : null}</>, body: <span className="text-fg-subtle">{s(d.reason)}</span>, meta: d.approvalId ? <Link className="text-accent-text hover:underline" href={`/approvals?id=${s(d.approvalId)}`}>Review</Link> : undefined };
    case "approval_resolved": return { head: <>{d.decision === "rejected" ? <span className="font-medium text-danger">Rejected</span> : <span className="font-medium text-success">Approved</span>} by <b className="font-medium text-fg">{s(d.by)}</b></>, body: d.comment ? <span className="text-fg-subtle">&ldquo;{s(d.comment)}&rdquo;</span> : undefined };
    case "node_started": return { head: <><b className="font-medium text-fg">{s(d.nodeName)}</b> started</> };
    case "node_finished": return { head: <><b className="font-medium text-fg">{s(d.nodeName)}</b> {d.status === "error" ? <span className="text-danger">failed</span> : "finished"}</>, detail: d.output ?? d.error, meta: d.durationMs ? <span className="tnum">{duration(Number(d.durationMs))}</span> : undefined };
    case "error": return { head: <span className="font-medium text-danger">{s(d.message)}</span> };
    case "message": return { head: <><b className="font-medium text-fg">{s(d.from)}</b>{d.to ? <> to <b className="font-medium text-fg">{s(d.to)}</b></> : null}</>, body: <span className="block border-l-2 border-border pl-3 text-fg-muted">{s(d.text)}</span> };
    case "memory_retrieved": return { head: <>Recalled <b className="font-medium text-fg">{Array.isArray(d.results) ? d.results.length : 0} memories</b> for &ldquo;{s(d.query)}&rdquo;</>, body: <MemoryRetrieved data={d} />, meta: <span className="tnum">top {s(d.topK || 8)} across {s(d.namespaces || 1)} namespaces</span> };
    case "memory_compacted": return { head: <>Compacted context to stay within the model window</>, body: <MemoryCompacted data={d} /> };
    case "memory_written": return { head: <>Saved to long-term memory</>, body: <MemoryWritten data={d} /> };
    default: return { head: e.type, detail: d };
  }
}

// ---------------------------------------------------------------- memory event bodies
export function MemoryRetrieved({ data }: { data: D }) {
  const results = (Array.isArray(data.results) ? data.results : []) as Array<{ id: string; strategy: keyof typeof STRATEGY_META; trust: string; score: number; preview: string; scopeName?: string }>;
  if (!results.length) return <span className="text-fg-subtle">Nothing relevant in memory yet.</span>;
  return (
    <ul className="mt-1.5 divide-y divide-border overflow-hidden rounded-md border border-border bg-surface">
      {results.map((r) => (
        <li key={r.id}>
          <Link href={`/memory?id=${r.id}`} className="flex items-center gap-3 px-3 py-2 text-[13px] hover:bg-surface-2">
            <span className="tnum w-9 shrink-0 text-right text-xs font-medium text-fg">{r.score.toFixed(2)}</span>
            <span className="h-1 w-12 shrink-0 overflow-hidden rounded-full bg-surface-3" aria-hidden><span className="block h-full rounded-full bg-accent" style={{ width: `${Math.min(100, r.score * 100)}%` }} /></span>
            <span className="min-w-0 flex-1 truncate text-fg-muted">{r.preview}</span>
            <Badge tone="outline" className="hidden sm:inline-flex">{STRATEGY_META[r.strategy]?.label ?? r.strategy}</Badge>
            {r.trust === "unverified" && <Badge tone="warning" className="hidden sm:inline-flex">Unverified</Badge>}
          </Link>
        </li>
      ))}
    </ul>
  );
}
export function MemoryCompacted({ data }: { data: D }) {
  const before = Number(data.beforeTokens ?? 0), after = Number(data.afterTokens ?? 0);
  const ratio = before ? after / before : 1;
  return (
    <div className="mt-1.5 rounded-md border border-border bg-surface px-3 py-2.5">
      <div className="grid grid-cols-[52px_1fr_auto] items-center gap-x-3 gap-y-1.5 text-xs">
        <span className="text-fg-subtle">Before</span>
        <span className="h-2 rounded-full bg-surface-3"><span className="block h-full rounded-full bg-fg-faint" style={{ width: "100%" }} /></span>
        <span className="tnum text-fg-muted">{num(before)} tokens</span>
        <span className="text-fg-subtle">After</span>
        <span className="h-2 rounded-full bg-surface-3"><span className="block h-full rounded-full bg-accent" style={{ width: `${Math.max(3, ratio * 100)}%` }} /></span>
        <span className="tnum font-medium text-fg">{num(after)} tokens</span>
      </div>
      <p className="mt-2 text-xs text-fg-subtle"><span className="tnum">{Math.round((1 - ratio) * 100)}%</span> smaller. {s(data.turnsSummarised)} older turns became one structured summary; the last {s(data.keptTurns ?? 6)} turns, pinned items and pending approvals were kept. Nothing was lost: the full transcript stays in short-term memory.</p>
    </div>
  );
}
export function MemoryWritten({ data }: { data: D }) {
  const strategies = (data.strategies ?? {}) as Record<string, number>;
  const chips: Array<[string, number, "accent" | "neutral" | "warning" | "danger"]> = [["new", Number(data.written ?? 0), "accent"], ["merged", Number(data.merged ?? 0), "neutral"], ["superseded", Number(data.superseded ?? 0), "neutral"], ["rejected", Number(data.rejected ?? 0), "danger"]];
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {chips.filter(([, n]) => n > 0).map(([l, n, t]) => <Badge key={l} tone={t}><span className="tnum">{n}</span> {l}</Badge>)}
      {Number(data.redacted ?? 0) > 0 && <Badge tone="warning"><Lock />{s(data.redacted)} redacted</Badge>}
      <span className="text-xs text-fg-subtle">{Object.entries(strategies).map(([k, v]) => `${v} ${STRATEGY_META[k as keyof typeof STRATEGY_META]?.label.toLowerCase() ?? k}`).join(", ")}</span>
    </div>
  );
}

// ---------------------------------------------------------------- timeline
export function EventRow({ event, last, compactMode }: { event: RunEventRecord; last?: boolean; compactMode?: boolean }) {
  const [open, setOpen] = useState(false);
  const st = TYPE_STYLE[event.type] ?? TYPE_STYLE.log!;
  const Icon = event.type === "approval_resolved" && (event.data as D).decision === "rejected" ? ShieldX : event.type === "node_finished" && (event.data as D).status === "error" ? AlertOctagon : st.icon;
  const tone = event.type === "approval_resolved" && (event.data as D).decision === "rejected" ? "text-danger bg-danger-soft" : event.type === "node_finished" && (event.data as D).status === "error" ? "text-danger bg-danger-soft" : st.tone;
  const t = title(event);
  return (
    <li className="relative flex gap-3 animate-fade-in">
      {!last && <span className="absolute left-[11px] top-7 bottom-0 w-px bg-border" aria-hidden />}
      <span className={cn("relative z-[1] mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full ring-4 ring-surface", tone)}><Icon className="size-3.5" /></span>
      <div className={cn("min-w-0 flex-1", compactMode ? "pb-3" : "pb-4")}>
        <div className="flex items-start gap-3">
          <p className="min-w-0 flex-1 text-sm leading-6 text-fg-muted">{t.head}</p>
          <span className="flex shrink-0 items-center gap-2 pt-0.5 text-xs text-fg-subtle">
            {t.meta && <span className="hidden sm:inline">{t.meta}</span>}
            <time dateTime={event.at} className="tnum">{timeOnly(event.at)}</time>
          </span>
        </div>
        {t.body && <div className="text-sm leading-6">{t.body}</div>}
        {t.detail !== undefined && t.detail !== null && (
          <div>
            <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-fg-subtle hover:text-fg">
              <ChevronRight className={cn("size-3 transition-transform", open && "rotate-90")} />{open ? "Hide" : "Show"} {event.type === "tool_call" ? "input" : "output"}
            </button>
            {open && <Preview value={t.detail} />}
          </div>
        )}
      </div>
    </li>
  );
}

export function EventTimeline({ events, compactMode, emptyText = "No events yet." }: { events: RunEventRecord[]; compactMode?: boolean; emptyText?: string }) {
  if (!events.length) return <p className="flex items-center gap-2 py-6 text-sm text-fg-subtle"><Square className="size-3.5" />{emptyText}</p>;
  return (
    <ol aria-label="Run events" className="relative">
      {events.map((e, i) => <EventRow key={e.id} event={e} last={i === events.length - 1} compactMode={compactMode} />)}
    </ol>
  );
}

