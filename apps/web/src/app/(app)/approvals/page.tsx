"use client";
import Link from "next/link";
import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ClipboardList, Inbox, ShieldAlert, X, ArrowUpRight, Bot, Network, Workflow as WorkflowIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { qk, LIVE_MS, usePendingHireRequests } from "@/lib/queries";
import { HireRequestsPanel } from "@/components/kz/hire-requests";
import { useCan } from "@/lib/permissions";
import { dateTime, relTime } from "@/lib/format";
import type { Approval } from "@/lib/types";
import { Page, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/input";
import { Segmented, Skeleton, Tabs, TabsList, TabsTrigger } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { AgentPortrait, ConnectorMark, UserAvatar } from "@/components/kz/portrait";
import { useCategoryOf } from "@/components/kz/hire-portrait";
import { useConnectors } from "@/lib/queries";
import { cn } from "@/lib/utils";

const KIND_ICON = { agent: Bot, division: Network, workflow: WorkflowIcon };
/** Agent results arrive as {result, summary}; show the readable text rather than escaped JSON. */
const fmt = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (typeof v === "number") return v.toLocaleString("en-KE");
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    if (typeof o.result === "string") return o.result;
    if (typeof o.summary === "string" && Object.keys(o).length <= 2) return o.summary;
  }
  return JSON.stringify(v, null, 2);
};
/** Routing ids that mean nothing to the person deciding. */
const HIDDEN_KEYS = new Set(["nodeId", "workflowId", "nodeName", "message"]);

function InputPreview({ a }: { a: Approval }) {
  const input = (a.action.input ?? {}) as Record<string, unknown>;
  const before = (a.before ?? null) as Record<string, unknown> | null;
  if (before && typeof input.fields === "object" && input.fields) {
    const after = input.fields as Record<string, unknown>;
    const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]));
    return (
      <div className="space-y-3">
        <dl className="grid grid-cols-[120px_1fr] gap-x-4 gap-y-1.5 text-sm">{Object.entries(input).filter(([k]) => k !== "fields").map(([k, v]) => <div key={k} className="contents"><dt className="text-fg-subtle">{k}</dt><dd className="font-mono text-[12.5px] text-fg">{fmt(v)}</dd></div>)}</dl>
        <div className="overflow-hidden rounded-lg border border-border">
          <table className="w-full text-sm">
            <thead><tr className="border-b border-border bg-surface-2 text-left text-xs text-fg-subtle"><th className="px-3 py-2 font-medium">Field</th><th className="px-3 py-2 font-medium">Now</th><th className="px-3 py-2 font-medium">After approval</th></tr></thead>
            <tbody className="divide-y divide-border-subtle">
              {keys.map((k) => { const changed = JSON.stringify(before[k]) !== JSON.stringify(after[k]); return (
                <tr key={k}>
                  <td className="px-3 py-2 font-mono text-[12px] text-fg-muted">{k}</td>
                  <td className={cn("tnum px-3 py-2", changed ? "bg-danger-soft text-danger line-through decoration-1" : "text-fg-muted")}>{fmt(before[k] ?? "–")}</td>
                  <td className={cn("tnum px-3 py-2", changed ? "bg-success-soft font-medium text-success" : "text-fg-muted")}>{fmt(after[k] ?? "–")}</td>
                </tr>
              ); })}
            </tbody>
          </table>
        </div>
      </div>
    );
  }
  return (
    <dl className="divide-y divide-border-subtle rounded-lg border border-border">
      {Object.entries(input).filter(([k]) => !(a.action.connector === "workflow" && HIDDEN_KEYS.has(k))).map(([k, v]) => {
        const text = fmt(v);
        const long = text.length > 80 || text.includes("\n");
        return (
          <div key={k} className={cn("px-3 py-2.5", long ? "block" : "grid grid-cols-[120px_1fr] gap-4")}>
            <dt className="text-xs text-fg-subtle">{k}</dt>
            <dd className={cn("text-sm text-fg", long && "mt-1.5 max-h-72 overflow-y-auto whitespace-pre-wrap leading-6 scrollbar-thin", typeof v === "object" && text.trimStart().startsWith("{") && "font-mono text-[12px]")}>{text}</dd>
          </div>
        );
      })}
    </dl>
  );
}

function Detail({ a, onDecided }: { a: Approval; onDecided: () => void }) {
  const qc = useQueryClient();
  const canDecide = useCan("approvals.decide");
  const categoryOf = useCategoryOf();
  const connectors = useConnectors();
  const conn = connectors.data?.find((c) => c.key === a.action.connector);
  const [comment, setComment] = useState("");
  useEffect(() => setComment(""), [a.id]);
  const decide = useMutation({
    mutationFn: (decision: "approve" | "reject") => api.approvals.decide(a.id, { decision, comment: comment.trim() || undefined }),
    onSuccess: (r) => { toast.success(r.status === "approved" ? "Approved. The work continues." : "Rejected. The agent has been told why.", { description: `${a.actionName} in ${a.connectorName}` }); qc.invalidateQueries({ queryKey: ["approvals"] }); qc.invalidateQueries({ queryKey: qk.dashboard }); onDecided(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const KindIcon = KIND_ICON[a.context.kind];
  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-border p-5">
        <div className="flex items-start gap-3">
          {a.requestedBy ? <AgentPortrait seed={a.requestedBy.hireId} category={categoryOf(a.requestedBy.templateId)} size={40} /> : <span className="flex size-10 items-center justify-center rounded-lg bg-surface-2 text-fg-subtle"><WorkflowIcon className="size-5" /></span>}
          <div className="min-w-0 flex-1">
            <p className="text-lg font-semibold text-fg">{a.requestedBy ? <>{a.requestedBy.displayName} wants to {a.actionName.toLowerCase()}</> : <>{a.context.refName} needs a decision{typeof (a.action.input as Record<string, unknown>)?.nodeName === "string" ? <span className="font-normal text-fg-subtle"> at &ldquo;{String((a.action.input as Record<string, unknown>).nodeName)}&rdquo;</span> : null}</>}</p>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-sm text-fg-subtle"><KindIcon className="size-3.5" />{a.context.refName}{a.context.taskTitle && <> on &ldquo;{a.context.taskTitle}&rdquo;</>}<span aria-hidden>·</span>{relTime(a.createdAt)}</p>
          </div>
          <Button asChild variant="ghost" size="sm"><Link href={`/runs/${a.runId}`}>View run<ArrowUpRight /></Link></Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5 scrollbar-thin">
        <div className="flex items-center gap-3 rounded-lg border border-border bg-surface-2/60 p-3">
          <ConnectorMark name={a.connectorName} category={conn?.category ?? ""} icon={conn?.icon} iconType={conn?.iconType} size={36} />
          <div className="min-w-0 flex-1"><p className="text-sm font-medium text-fg">{a.actionName} <span className="font-normal text-fg-subtle">in {a.connectorName}</span></p><p className="text-xs text-fg-subtle">{conn?.actions.find((x) => x.key === a.action.action)?.description}</p></div>
          {a.risk === "high" && <Badge tone="warning"><ShieldAlert />High risk</Badge>}
        </div>
        <div><p className="mb-1.5 text-xs font-medium text-fg-subtle">Why</p><p className="text-sm text-fg">{a.reason}</p></div>
        <div><p className="mb-1.5 text-xs font-medium text-fg-subtle">Exactly what will be sent</p><InputPreview a={a} /></div>
      </div>
      {a.status === "pending" ? (
        <div className="border-t border-border p-4">
          <label htmlFor="decision-comment" className="sr-only">Comment</label>
          <Textarea id="decision-comment" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} disabled={!canDecide} placeholder={canDecide ? "Add a note for the agent (optional). Required context helps it retry well after a rejection." : "Only managers, admins and owners can decide."} />
          <div className="mt-3 flex items-center justify-end gap-2">
            <Button variant="secondary" disabled={!canDecide} loading={decide.isPending && decide.variables === "reject"} onClick={() => decide.mutate("reject")}><X />Reject</Button>
            <Button variant="primary" disabled={!canDecide} loading={decide.isPending && decide.variables === "approve"} onClick={() => decide.mutate("approve")}><Check />Approve</Button>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-3 border-t border-border p-4">
          {a.decidedByName && <UserAvatar name={a.decidedByName} />}
          <div className="text-sm"><p className="text-fg"><b className="font-medium">{a.status === "approved" ? "Approved" : a.status === "rejected" ? "Rejected" : "Expired"}</b>{a.decidedByName && <> by {a.decidedByName}</>}{a.decidedAt && <span className="text-fg-subtle"> on {dateTime(a.decidedAt)}</span>}</p>{a.comment && <p className="mt-1 text-fg-muted">&ldquo;{a.comment}&rdquo;</p>}</div>
        </div>
      )}
    </div>
  );
}

function Inbox_() {
  const params = useSearchParams();
  const router = useRouter();
  const decidesRequests = useCan("hires.create");
  const tab = decidesRequests && params.get("tab") === "requests" ? "requests" : "actions";
  const requests = usePendingHireRequests(decidesRequests);
  const [view, setView] = useState<"pending" | "decided">("pending");
  const list = useQuery({ queryKey: qk.approvals("all"), queryFn: () => api.approvals.list(), refetchInterval: LIVE_MS * 2 });
  const categoryOf = useCategoryOf();
  const items = (list.data ?? []).filter((a) => (view === "pending" ? a.status === "pending" : a.status !== "pending"));
  const pendingCount = (list.data ?? []).filter((a) => a.status === "pending").length;
  const selectedId = params.get("id") ?? items[0]?.id;
  const selected = list.data?.find((a) => a.id === selectedId) ?? items[0];
  const select = (id: string) => router.replace(`/approvals?id=${id}`, { scroll: false });
  const setTab = (t: string) => router.replace(t === "requests" ? "/approvals?tab=requests" : "/approvals", { scroll: false });
  const tabs = decidesRequests && (
    <Tabs value={tab} onValueChange={setTab}>
      <TabsList className="mb-5">
        <TabsTrigger value="actions"><ShieldAlert />Agent actions{pendingCount ? <span className="tnum ml-1 rounded-full bg-accent px-1.5 text-2xs font-semibold text-accent-fg">{pendingCount}</span> : null}</TabsTrigger>
        <TabsTrigger value="requests"><ClipboardList />Hire requests{requests.data?.length ? <span className="tnum ml-1 rounded-full bg-accent px-1.5 text-2xs font-semibold text-accent-fg">{requests.data.length}</span> : null}</TabsTrigger>
      </TabsList>
    </Tabs>
  );
  if (tab === "requests") {
    return (
      <Page wide>
        <PageHeader title="Approvals" description="Hiring is admin-only. Decide who gets which agent, and for how many hours a month." />
        {tabs}
        <HireRequestsPanel mode="admin" />
      </Page>
    );
  }
  return (
    <Page wide>
      <PageHeader title="Approvals" description="Agents and workflows stop here before sending, paying or changing anything outside Kazini. Nothing runs until you decide."
        actions={<Segmented label="Show" value={view} onChange={setView} options={[{ value: "pending", label: <>Waiting <span className="tnum ml-1 text-fg-subtle">{pendingCount}</span></> }, { value: "decided", label: "Decided" }]} />} />
      {tabs}
      {list.error ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : list.isLoading ? <Skeleton className="h-[560px] rounded-lg" /> : items.length === 0 ? (
        <Card><EmptyState icon={<Inbox />} title={view === "pending" ? "Nothing needs you" : "No decisions yet"} description={view === "pending" ? "When an agent wants to do something risky, it appears here and the work pauses." : undefined} /></Card>
      ) : (
        <Card className="grid min-h-[600px] overflow-hidden md:grid-cols-[360px_minmax(0,1fr)]">
          <ul className="divide-y divide-border-subtle border-b border-border md:border-r md:border-b-0" aria-label="Requests">
            {items.map((a) => (
              <li key={a.id}>
                <button type="button" onClick={() => select(a.id)} aria-current={selected?.id === a.id}
                  className={cn("flex w-full gap-3 px-4 py-3.5 text-left transition-colors hover:bg-surface-2/60", selected?.id === a.id && "bg-accent-soft/50 shadow-[inset_2px_0_0_var(--accent)]")}>
                  {a.requestedBy ? <AgentPortrait seed={a.requestedBy.hireId} category={categoryOf(a.requestedBy.templateId)} size={32} /> : <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-fg-subtle"><WorkflowIcon className="size-4" /></span>}
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-2"><span className="truncate text-sm font-medium text-fg">{a.requestedBy?.displayName ?? a.context.refName}</span><span className="shrink-0 text-xs text-fg-subtle">{relTime(a.createdAt)}</span></span>
                    <span className="block truncate text-sm text-fg-muted">{a.actionName} in {a.connectorName}</span>
                    <span className="mt-1 block truncate text-xs text-fg-subtle">{a.reason}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <div className="min-w-0">{selected && <Detail a={selected} onDecided={() => { const next = items.find((x) => x.id !== selected.id); if (next) select(next.id); }} />}</div>
        </Card>
      )}
    </Page>
  );
}

export default function ApprovalsPage() {
  return <Suspense><Inbox_ /></Suspense>;
}
