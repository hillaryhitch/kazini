"use client";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { ArrowUpRight, ChevronRight, Download, Eye, Footprints, Link2, Lock, ShieldAlert, ShieldCheck, ShieldX } from "lucide-react";
import { toast } from "sonner";
import { api, MOCK } from "@/lib/api";
import { useCan } from "@/lib/permissions";
import { useHires } from "@/lib/queries";
import { duration, num, relTime, timeOnly, dateTime } from "@/lib/format";
import type { TrailEntry, TrailQuery } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Textarea } from "@/components/ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/dropdown";
import { Skeleton, Tooltip } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { DENIAL_LABEL, trailKindMeta } from "./trail-meta";
import { cn } from "@/lib/utils";

const s = (v: unknown) => (v == null ? "" : String(v));

// ---------------------------------------------------------------- integrity & export
export function TrailIntegrity() {
  const canAudit = useCan("audit.view");
  const v = useQuery({ queryKey: ["trail", "verify"], queryFn: api.trail.verify, enabled: canAudit, staleTime: 60_000, retry: false });
  if (!canAudit) return null;
  if (v.isLoading) return <Badge tone="neutral"><Link2 />Checking chain…</Badge>;
  if (v.error || !v.data) return <Tooltip content="The integrity check couldn't run. Try again later."><Badge tone="neutral"><Link2 />Chain not checked</Badge></Tooltip>;
  return v.data.ok
    ? <Tooltip content={`Every entry's hash links to the one before it. ${num(v.data.checked)} entries re-computed just now.`}><Badge tone="success"><ShieldCheck />Chain intact · {num(v.data.checked)} entries</Badge></Tooltip>
    : <Tooltip content="An entry no longer matches its hash: the trail may have been altered. Contact your Kazini operator."><Badge tone="danger"><ShieldX />Chain broken at #{v.data.firstBrokenSeq}</Badge></Tooltip>;
}

export function TrailExport({ query, items }: { query: { from?: string; to?: string }; items: TrailEntry[] }) {
  const canAudit = useCan("audit.view");
  if (!canAudit) return null;
  const download = (format: "jsonl" | "csv") => {
    if (MOCK) {
      const body = format === "jsonl" ? items.map((e) => JSON.stringify(e)).join("\n")
        : ["seq,createdAt,kind,actor,runId,hireId,summary", ...items.map((e) => [e.seq, e.createdAt, e.kind, e.actor, e.runId ?? "", e.hireId ?? "", `"${e.summary.replace(/"/g, '""')}"`].join(","))].join("\n");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([body], { type: format === "csv" ? "text/csv" : "application/x-ndjson" }));
      a.download = `kazini-trail.${format}`; a.click(); URL.revokeObjectURL(a.href);
      return;
    }
    const a = document.createElement("a");
    a.href = api.trail.exportUrl(format, query); a.download = `kazini-trail.${format}`; a.rel = "noopener"; a.click();
    toast.success(`Exporting the trail as ${format.toUpperCase()}`, { description: "The export is audited." });
  };
  return (
    <Menu>
      <MenuTrigger asChild><Button size="md"><Download />Export</Button></MenuTrigger>
      <MenuContent>
        <MenuItem onSelect={() => download("jsonl")}>JSON Lines (.jsonl)</MenuItem>
        <MenuItem onSelect={() => download("csv")}>Spreadsheet (.csv)</MenuItem>
      </MenuContent>
    </Menu>
  );
}

// ---------------------------------------------------------------- reveal
function RevealDialog({ entry, onClose }: { entry: TrailEntry; onClose: () => void }) {
  const [reason, setReason] = useState("");
  const reveal = useMutation({ mutationFn: () => api.trail.get(entry.id, { reason: reason.trim() }), onError: (e: Error) => toast.error("Couldn't reveal", { description: e.message }) });
  const ok = reason.trim().length >= 10;
  const shown = reveal.data?.sensitive;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="lg" title={shown ? "Full content" : "Reveal full content?"} description={shown ? `${trailKindMeta(entry.kind).label} #${entry.seq}. Your access was recorded in the audit log.` : "Prompts, tool inputs and outputs are encrypted. Decrypting them is recorded in the audit log with your reason."}
        footer={shown ? <Button variant="primary" onClick={onClose}>Done</Button> : <><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!ok} loading={reveal.isPending} onClick={() => reveal.mutate()}><Eye />Reveal</Button></>}>
        {shown !== undefined ? (
          shown ? <pre className="max-h-[50vh] overflow-auto rounded-md border border-border bg-surface-2 px-3 py-2 font-mono text-[11.5px] leading-[18px] text-fg-muted scrollbar-thin">{JSON.stringify(shown, null, 2)}</pre>
            : <p className="text-sm text-fg-subtle">This entry has no sealed content.</p>
        ) : (
          <form onSubmit={(e) => { e.preventDefault(); if (ok) reveal.mutate(); }}>
            <Field label="Reason" help="At least 10 characters, e.g. the incident or ticket you're investigating." error={reason && !ok ? "Say a little more about why" : undefined}>
              <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Investigating ticket SEC-142: unexpected Slack post" maxLength={500} />
            </Field>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- entries
function Chips({ e }: { e: TrailEntry }) {
  const d = e.data;
  const chips: React.ReactNode[] = [];
  if (e.kind === "tool.call" || e.kind === "tool.result") {
    if (d.connector) chips.push(<code key="t" className="rounded bg-surface-2 px-1 font-mono text-[11.5px] text-fg-muted">{s(d.connector)}.{s(d.action)}</code>);
    if (d.risk === "high") chips.push(<Badge key="r" tone="warning"><ShieldAlert />High risk</Badge>);
    else if (d.risk === "low") chips.push(<Badge key="r" tone="outline">Low risk</Badge>);
    if (d.ok === false) chips.push(<Badge key="ok" tone="danger">Failed</Badge>);
    if (d.durationMs !== undefined) chips.push(<span key="d" className="tnum text-xs text-fg-subtle">{duration(Number(d.durationMs))}</span>);
  }
  const choice = d.decision ?? d.choice;
  if (e.kind === "decision" && choice) chips.push(<Badge key="c" tone="accent">{s(choice).replace(/_/g, " ")}</Badge>);
  if (e.kind === "decision" && Array.isArray(d.tools) && d.tools.length) chips.push(<code key="dt" className="rounded bg-surface-2 px-1 font-mono text-[11.5px] text-fg-muted">{(d.tools as string[]).join(", ")}</code>);
  if (e.kind === "tool.call" && d.requiresApproval) chips.push(<Badge key="ra" tone="warning">Needs approval</Badge>);
  if (e.kind === "tool.result" && d.error) chips.push(<span key="er" className="text-xs text-danger">{s(d.error).slice(0, 140)}</span>);
  if (e.kind === "run.finished" && d.totals && typeof d.totals === "object") { const t = d.totals as Record<string, number>; chips.push(<span key="tot" className="tnum text-xs text-fg-subtle">{t.nodes !== undefined ? `${num(t.success ?? 0)} of ${num(t.nodes)} steps succeeded · ${duration(t.durationMs ?? 0)}` : `${num(t.llmCalls ?? 0)} model calls · ${num(t.toolCalls ?? 0)} tool calls · $${(t.costUsd ?? 0).toFixed(4)}`}</span>); }
  if (e.kind === "policy.denied" && d.reason) chips.push(<Badge key="p" tone="danger">{DENIAL_LABEL[s(d.reason)] ?? s(d.reason)}</Badge>);
  if (e.kind === "approval.decided" && d.decision) chips.push(<Badge key="a" tone={d.decision === "rejected" ? "danger" : "success"}>{s(d.decision)}</Badge>);
  if ((e.kind === "llm.response" || e.kind === "llm.request") && (d.inputTokens || d.outputTokens)) chips.push(<span key="tk" className="tnum text-xs text-fg-subtle">{num(Number(d.inputTokens ?? 0))} in · {num(Number(d.outputTokens ?? 0))} out{d.latencyMs ? ` · ${duration(Number(d.latencyMs))}` : ""}</span>);
  if (e.kind === "memory.compacted" && d.beforeTokens) chips.push(<span key="mc" className="tnum text-xs text-fg-subtle">{num(Number(d.beforeTokens))} → {num(Number(d.afterTokens ?? 0))} tokens</span>);
  if (e.actor === "human") chips.push(<Badge key="actor" tone="outline">By a person</Badge>);
  return <>{chips}</>;
}

function TrailRow({ e, last }: { e: TrailEntry; last: boolean }) {
  const canAudit = useCan("audit.view");
  const [open, setOpen] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const meta = trailKindMeta(e.kind);
  const denied = e.kind === "policy.denied";
  const rationale = e.kind === "decision" && e.data.rationale ? s(e.data.rationale) : null;
  const detail = Object.fromEntries(Object.entries(e.data).filter(([k]) => k !== "rationale"));
  return (
    <li className={cn("relative flex gap-3", denied && "-mx-2 rounded-lg bg-danger-soft/60 px-2 pt-2")}>
      {!last && <span className="absolute left-[11px] top-7 bottom-0 w-px bg-border" aria-hidden />}
      <Tooltip content={meta.label}><span className={cn("relative z-[1] mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full ring-4", denied ? "ring-transparent" : "ring-surface", meta.tone)}><meta.icon className="size-3.5" aria-label={meta.label} /></span></Tooltip>
      <div className="min-w-0 flex-1 pb-3.5">
        <div className="flex items-start gap-3">
          <p className={cn("min-w-0 flex-1 text-sm leading-6", denied ? "font-medium text-danger" : "text-fg")}>
            <span className="sr-only">{meta.label}: </span>{e.summary || meta.label}
          </p>
          <span className="flex shrink-0 items-center gap-2 pt-0.5 text-xs text-fg-subtle">
            <span className="tnum hidden sm:inline">#{e.seq}</span>
            <time dateTime={e.createdAt} title={dateTime(e.createdAt)} className="tnum">{timeOnly(e.createdAt)}</time>
          </span>
        </div>
        {rationale && <p className="mt-1 border-l-2 border-accent-border pl-3 text-sm leading-6 text-fg-muted">{rationale}</p>}
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <Chips e={e} />
          {Object.keys(detail).length > 0 && (
            <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="inline-flex items-center gap-1 text-xs font-medium text-fg-subtle hover:text-fg">
              <ChevronRight className={cn("size-3 transition-transform", open && "rotate-90")} />{open ? "Hide" : "Show"} details
            </button>
          )}
          {e.hasSensitive && (canAudit
            ? <button type="button" onClick={() => setRevealing(true)} className="inline-flex items-center gap-1 text-xs font-medium text-accent-text hover:underline"><Eye className="size-3" />Reveal full content</button>
            : <Tooltip content="Full prompts and tool data are encrypted. Owners and admins can reveal them, with a reason."><span className="inline-flex items-center gap-1 text-xs text-fg-subtle"><Lock className="size-3" />Sealed content</span></Tooltip>)}
        </div>
        {open && <pre className="mt-2 max-h-56 overflow-auto rounded-md border border-border bg-surface-2 px-3 py-2 font-mono text-[11.5px] leading-[18px] text-fg-muted scrollbar-thin">{JSON.stringify(detail, null, 2)}</pre>}
      </div>
      {revealing && <RevealDialog entry={e} onClose={() => setRevealing(false)} />}
    </li>
  );
}

interface RunGroup { runId: string | null; entries: TrailEntry[] }
/** Groups consecutive pages of newest-first entries by run, keeping each run's entries oldest-first. */
export function groupByRun(items: TrailEntry[]): RunGroup[] {
  const groups = new Map<string, RunGroup>();
  for (const e of items) {
    const root = e.rootRunId ?? e.runId;
    const k = root ?? "none";
    if (!groups.has(k)) groups.set(k, { runId: root ?? null, entries: [] });
    groups.get(k)!.entries.push(e);
  }
  return [...groups.values()].map((g) => ({ ...g, entries: [...g.entries].sort((a, b) => a.seq - b.seq) }));
}

function GroupCard({ g, hireName, collapsed }: { g: RunGroup; hireName: (id: string | null) => string | null; collapsed?: boolean }) {
  const [open, setOpen] = useState(!collapsed);
  const started = g.entries.find((e) => e.kind === "run.started" && (e.runId === g.runId || !g.runId)) ?? g.entries.find((e) => e.kind === "run.started");
  const finished = g.entries.find((e) => e.kind === "run.finished" && e.runId === g.runId);
  const childRuns = new Set(g.entries.map((e) => e.runId).filter((x) => x && x !== g.runId)).size;
  const denials = g.entries.filter((e) => e.kind === "policy.denied").length;
  const highRisk = g.entries.filter((e) => e.kind === "tool.call" && e.data.risk === "high").length;
  const who = hireName(g.entries.find((e) => e.hireId)?.hireId ?? null);
  const first = g.entries[0]!;
  const title = started?.summary || (g.runId ? `Run ${g.runId.slice(0, 8)}` : "Outside a run");
  return (
    <Card>
      <div className="flex items-center gap-3 px-4 py-3">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-3 text-left">
          <ChevronRight className={cn("size-4 shrink-0 text-fg-subtle transition-transform", open && "rotate-90")} />
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold text-fg">{title}</span>
            <span className="block truncate text-xs text-fg-subtle">{who ? `${who} · ` : ""}{relTime(first.createdAt)} · {num(g.entries.length)} entries{childRuns ? ` · ${childRuns} delegated ${childRuns === 1 ? "run" : "runs"}` : ""}{finished ? ` · ${finished.summary}` : ""}</span>
          </span>
        </button>
        {highRisk > 0 && <Badge tone="warning"><ShieldAlert />{highRisk} high risk</Badge>}
        {denials > 0 && <Badge tone="danger">{denials} denied</Badge>}
        {g.runId && <Button asChild variant="ghost" size="sm"><Link href={`/runs/${g.runId}`}>Run<ArrowUpRight /></Link></Button>}
      </div>
      {open && <ol aria-label="Trail entries" className="border-t border-border px-4 pt-4">{g.entries.map((e, i) => <TrailRow key={e.id} e={e} last={i === g.entries.length - 1} />)}</ol>}
    </Card>
  );
}

/** Paged, run-grouped trail for any filter. Used by the Agent trail screen and the "Trail" tabs. */
export function TrailTimeline({ query, emptyText, onItems }: { query: TrailQuery; emptyText?: string; onItems?: (items: TrailEntry[]) => void }) {
  const hires = useHires();
  const trail = useInfiniteQuery({
    queryKey: ["trail", query], initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.trail.list({ ...query, cursor: pageParam }),
    getNextPageParam: (p) => p.nextCursor ?? undefined, retry: false,
  });
  const items = useMemo(() => trail.data?.pages.flatMap((p) => p.items) ?? [], [trail.data]);
  useEffect(() => { onItems?.(items); }, [items, onItems]);
  const hireName = (id: string | null) => (id ? hires.data?.find((h) => h.id === id)?.displayName ?? null : null);
  const groups = useMemo(() => groupByRun(items), [items]);
  if (trail.error) return <Card><ErrorState error={trail.error} onRetry={() => trail.refetch()} /></Card>;
  if (trail.isLoading) return <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-16 rounded-lg" />)}</div>;
  if (!items.length) return <Card><EmptyState icon={<Footprints />} title="No trail entries" description={emptyText ?? "Every decision, tool call, request and memory operation an agent makes is recorded here, in order."} /></Card>;
  return (
    <div className="space-y-3">
      {groups.map((g, i) => <GroupCard key={g.runId ?? "none"} g={g} hireName={hireName} collapsed={i > 2 && !query.runId} />)}
      {trail.hasNextPage && <div className="flex justify-center pt-1"><Button size="sm" loading={trail.isFetchingNextPage} onClick={() => trail.fetchNextPage()}>Load older entries</Button></div>}
    </div>
  );
}

/** Compact header + timeline for a detail page tab. */
export function TrailTab({ query, subject }: { query: TrailQuery; subject: string }) {
  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-md font-semibold text-fg">Agent trail</h2>
          <p className="text-sm text-fg-subtle">Tamper-evident record of every decision, tool call, request and memory operation for {subject}.</p>
        </div>
        <div className="flex items-center gap-2"><TrailIntegrity /><Button asChild size="sm" variant="ghost"><Link href={`/trail?${new URLSearchParams(Object.entries(query).filter(([, v]) => v) as Array<[string, string]>).toString()}`}>Open in Agent trail<ArrowUpRight /></Link></Button></div>
      </div>
      <TrailTimeline query={query} emptyText={`Nothing recorded for ${subject} yet.`} />
    </div>
  );
}
