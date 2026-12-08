"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ArrowLeft, Ban } from "lucide-react";
import { toast } from "sonner";
import { HarnessTag } from "@/components/kz/harness-tag";
import { api } from "@/lib/api";
import { useCan } from "@/lib/permissions";
import { useRunStream } from "@/lib/use-run-stream";
import { compact, dateTime, duration, kes, num, usd } from "@/lib/format";
import type { RunEventTypeT } from "@/lib/types";
import { Page } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/misc";
import { ErrorState } from "@/components/ui/states";
import { EventTimeline } from "@/components/kz/events";
import { LiveDot, RunStatusBadge } from "@/components/kz/status";
import { WaitingBanner } from "@/components/kz/waiting-banner";
import { KIND_ICON } from "@/components/kz/runs-table";
import { RunArtifacts } from "@/components/kz/artifacts";
import { UsageByAgent } from "@/components/kz/usage-by-agent";
import { TrailTab } from "@/components/kz/trail";
import { Segmented } from "@/components/ui/misc";
import { cn } from "@/lib/utils";

const FILTERS: Array<{ key: string; label: string; types: RunEventTypeT[] | null }> = [
  { key: "all", label: "Everything", types: null },
  { key: "llm", label: "Model calls", types: ["llm_call"] },
  { key: "tools", label: "Tools", types: ["tool_call", "tool_result"] },
  { key: "team", label: "Delegation & messages", types: ["delegation", "message"] },
  { key: "approvals", label: "Approvals", types: ["approval_requested", "approval_resolved"] },
  { key: "memory", label: "Memory", types: ["memory_retrieved", "memory_compacted", "memory_written"] },
  { key: "steps", label: "Workflow steps", types: ["node_started", "node_finished"] },
];

export default function RunDetailPage() {
  const money = useCan("benefits.view");
  const { id } = useParams<{ id: string }>();
  const run = useRunStream(id);
  const canCancel = useCan("workflows.run");
  const [filter, setFilter] = useState("all");
  const [view, setView] = useState<"timeline" | "trail">("timeline");
  const cancel = useMutation({ mutationFn: () => api.runs.cancel(id), onSuccess: () => toast.success("Run cancelled"), onError: (e: Error) => toast.error(e.message) });
  const r = run.data;
  const llm = useMemo(() => (r?.events ?? []).filter((e) => e.type === "llm_call"), [r?.events]);
  const tokensIn = llm.reduce((s, e) => s + Number(e.data.inputTokens ?? 0), 0) || r?.inputTokens || 0;
  const tokensOut = llm.reduce((s, e) => s + Number(e.data.outputTokens ?? 0), 0) || r?.outputTokens || 0;
  if (run.error) return <Page><ErrorState error={run.error} onRetry={() => run.refetch()} /></Page>;
  if (!r) return <Page><Skeleton className="h-24 rounded-lg" /><Skeleton className="mt-6 h-96 rounded-lg" /></Page>;
  const Icon = KIND_ICON[r.kind];
  const f = FILTERS.find((x) => x.key === filter)!;
  const events = f.types ? r.events.filter((e) => f.types!.includes(e.type)) : r.events;
  const refHref = r.kind === "agent" ? `/team/${r.refId}` : r.kind === "division" ? `/divisions/${r.refId}` : `/workflows/${r.refId}`;
  const present = new Set(r.events.map((e) => e.type));
  return (
    <Page>
      <Link href="/runs" className="mb-5 inline-flex items-center gap-1.5 text-sm text-fg-subtle hover:text-fg"><ArrowLeft className="size-3.5" />Runs</Link>
      <header className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2"><h1 className="display text-2xl text-fg">{r.taskTitle ?? r.refName}</h1><RunStatusBadge status={r.status} /><HarnessTag harness={r.harness} /></div>
          <p className="mt-1 flex items-center gap-1.5 text-sm text-fg-subtle"><Icon className="size-3.5" /><span className="capitalize">{r.kind}</span> run by <Link href={refHref} className="font-medium text-fg-muted hover:underline">{r.refName}</Link>{r.startedAt && <> on {dateTime(r.startedAt)}</>}</p>
        </div>
        {canCancel && run.isLive && <Button onClick={() => cancel.mutate()} loading={cancel.isPending}><Ban />Cancel run</Button>}
      </header>
      {r.status === "waiting_approval" && <WaitingBanner approvals={r.pendingApprovals ?? []} />}
      {r.error && <p role="alert" className="mt-4 rounded-lg border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-danger-soft px-4 py-3 text-sm text-danger">{r.error}</p>}

      <Card className={cn("mt-6 grid grid-cols-2 gap-px overflow-hidden bg-border [&>*]:bg-surface", money ? "md:grid-cols-5" : "md:grid-cols-3")}>
        {[
          ["Active time", r.activeSeconds ? duration(r.activeSeconds * 1000) : "–", "Approval waits not billed"],
          ...(money ? [
            ["Charge", kes(r.chargeKes, { decimals: true }), "At the hire's hourly rate"],
            ["Model cost", usd(r.costUsd), `${kes(r.costUsd * 129)} at 129 KES/USD`],
          ] : []),
          ["Tokens", compact(tokensIn + tokensOut), `${compact(tokensIn)} in, ${compact(tokensOut)} out`],
          ["Events", num(r.events.length), `${llm.length} model calls`],
        ].map(([l, v, s]) => <div key={l} className="px-5 py-4"><p className="text-sm text-fg-subtle">{l}</p><p className="tnum mt-1 text-xl font-semibold text-fg">{v}</p><p className="text-xs text-fg-subtle">{s}</p></div>)}
      </Card>

      <div className="mt-8 flex items-center justify-between gap-4"><Segmented label="View" value={view} onChange={setView} options={[{ value: "timeline", label: "Timeline" }, { value: "trail", label: "Agent trail" }]} />{r.children && r.children.length > 0 && <p className="text-sm text-fg-subtle">{r.children.length} child {r.children.length === 1 ? "run" : "runs"}: {r.children.slice(0, 3).map((c, i) => <span key={c.id}>{i > 0 && ", "}<Link className="text-accent-text hover:underline" href={`/runs/${c.id}`}>{c.taskTitle ?? c.refName}</Link></span>)}</p>}</div>
      {r.usage && r.usage.byAgent.length > 0 && r.kind !== "agent" && <UsageByAgent usage={r.usage} money={money} />}
      <div className="mt-6"><RunArtifacts runId={r.id} /></div>
      {view === "trail" ? <div className="mt-6"><TrailTab query={{ runId: r.id }} subject="this run" /></div> : <div className="mt-6 grid gap-6 lg:grid-cols-[200px_minmax(0,1fr)]">
        <nav aria-label="Filter events" className="flex gap-1 overflow-x-auto lg:flex-col">
          {FILTERS.filter((x) => !x.types || x.types.some((t) => present.has(t))).map((x) => {
            const count = x.types ? r.events.filter((e) => x.types!.includes(e.type)).length : r.events.length;
            return (
              <button key={x.key} type="button" onClick={() => setFilter(x.key)} aria-pressed={filter === x.key}
                className={cn("flex h-8 shrink-0 items-center justify-between gap-3 rounded-md px-2.5 text-sm text-fg-muted hover:bg-surface-2 hover:text-fg", filter === x.key && "bg-surface text-fg shadow-sm ring-1 ring-border")}>
                {x.label}<span className="tnum text-xs text-fg-subtle">{count}</span>
              </button>
            );
          })}
        </nav>
        <Card className="p-5">
          <div className="mb-4 flex items-center justify-between"><h2 className="text-md font-semibold text-fg">Timeline</h2>{run.isLive && <span className="flex items-center gap-1.5 text-xs text-fg-subtle"><LiveDot />Streaming</span>}</div>
          <div aria-live="polite"><EventTimeline events={events} emptyText="No events of this kind." /></div>
        </Card>
      </div>}
    </Page>
  );
}
