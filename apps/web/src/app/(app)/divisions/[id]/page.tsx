"use client";
import Link from "next/link";
import { useParams, useSearchParams, useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowLeft, Brain, CirclePause, FileText, KanbanSquare, Network, Play, Activity, Download, Footprints } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { qk, LIVE_MS } from "@/lib/queries";
import { useCan } from "@/lib/permissions";
import { hours, kes, relTime } from "@/lib/format";
import type { DivisionDetail, Task, TaskStatusT } from "@/lib/types";
import { Page } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader } from "@/components/ui/card";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/input";
import { Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/misc";
import { EmptyState, ErrorState, Meter } from "@/components/ui/states";
import { OrgChart, type OrgMember } from "@/components/kz/org-chart";
import { AgentPortrait } from "@/components/kz/portrait";
import { LiveDot } from "@/components/kz/status";
import { EventTimeline } from "@/components/kz/events";
import { MemoryPanel } from "@/components/kz/memory";
import { RunsTable } from "@/components/kz/runs-table";
import { TrailTab } from "@/components/kz/trail";
import { cn } from "@/lib/utils";

/** Division hires are named "<Role> · <Division>"; inside the division the suffix is noise. */
function shortName(n: string, division: string) {
  const suffix = ` · ${division}`;
  return n.endsWith(suffix) ? n.slice(0, -suffix.length) : n;
}

const COLUMNS: Array<{ key: TaskStatusT[]; label: string; tone: string }> = [
  { key: ["todo"], label: "To do", tone: "bg-fg-faint" },
  { key: ["in_progress"], label: "In progress", tone: "bg-info" },
  { key: ["waiting_approval"], label: "Waiting approval", tone: "bg-warning" },
  { key: ["done", "failed", "cancelled"], label: "Done", tone: "bg-success" },
];

function Kanban({ d }: { d: DivisionDetail }) {
  const tasks = d.tasks.filter((t) => t.parentTaskId);
  const hireOf = (t: Task) => d.members.find((m) => m.hire.id === t.hireId);
  return (
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
      {COLUMNS.map((c) => {
        const col = tasks.filter((t) => c.key.includes(t.status));
        return (
          <section key={c.label} aria-label={c.label} className="flex flex-col rounded-lg border border-border bg-surface-2/60 p-2">
            <h3 className="flex items-center gap-2 px-1.5 pt-1 pb-2 text-sm font-medium text-fg"><span className={cn("size-2 rounded-full", c.tone)} />{c.label}<span className="tnum ml-auto text-xs font-normal text-fg-subtle">{col.length}</span></h3>
            <ul className="flex flex-col gap-2">
              {col.map((t) => {
                const m = hireOf(t);
                return (
                  <li key={t.id} className="rounded-md border border-border bg-surface p-3 shadow-xs">
                    <p className="text-sm font-medium leading-5 text-fg">{t.title}</p>
                    {t.result?.summary && <p className="mt-1 line-clamp-3 text-xs text-fg-subtle">{t.result.summary}</p>}
                    <div className="mt-2.5 flex items-center gap-2 text-xs text-fg-subtle">
                      {m && <AgentPortrait seed={m.hire.id} category={m.hire.template.category} size={18} />}
                      <span className="truncate">{m ? shortName(m.hire.displayName, d.name) : null}</span>
                      <span className="ml-auto shrink-0">{relTime(t.updatedAt)}</span>
                    </div>
                  </li>
                );
              })}
              {col.length === 0 && <li className="rounded-md border border-dashed border-border px-3 py-6 text-center text-xs text-fg-subtle">Nothing here</li>}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function Report({ markdown, name }: { markdown: string; name: string }) {
  const download = () => {
    const blob = new Blob([markdown], { type: "text/markdown" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-report.md`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <Card className="mx-auto max-w-[820px]">
      <div className="flex items-center justify-between border-b border-border px-6 py-3">
        <p className="flex items-center gap-2 text-sm text-fg-subtle"><FileText className="size-4" />Final report from the division lead</p>
        <Button size="sm" variant="ghost" onClick={download}><Download />Download .md</Button>
      </div>
      <article className="prose-kz px-6 py-6 sm:px-10 sm:py-8">
        {/* react-markdown without rehype-raw: raw HTML in agent output is not rendered. */}
        <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{ a: ({ href, children }) => <a href={href} rel="noopener noreferrer nofollow" target="_blank">{children}</a> }}>{markdown}</ReactMarkdown>
      </article>
    </Card>
  );
}

export default function DivisionDetailPage() {
  const money = useCan("benefits.view");
  const { id } = useParams<{ id: string }>();
  const search = useSearchParams();
  const router = useRouter();
  const qc = useQueryClient();
  const canRun = useCan("divisions.run");
  const canManage = useCan("divisions.create");
  const [rerun, setRerun] = useState(false);
  const [goal, setGoal] = useState("");
  const div = useQuery({ queryKey: qk.division(id), queryFn: () => api.divisions.get(id), refetchInterval: (q) => (q.state.data?.status === "active" ? LIVE_MS : false) });
  const run = useMutation({
    mutationFn: () => api.divisions.run(id, goal.trim() || undefined),
    onSuccess: () => { toast.success("Division run started", { description: "The lead is planning the work now." }); setRerun(false); qc.invalidateQueries({ queryKey: ["divisions"] }); },
    onError: (e: Error) => toast.error(e.message),
  });
  const pause = useMutation({
    mutationFn: (status: "active" | "paused") => api.divisions.update(id, { status }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["divisions"] }); },
    onError: (e: Error) => toast.error(e.message),
  });
  const short = (n: string) => (div.data ? shortName(n, div.data.name) : n);
  const members: OrgMember[] = useMemo(() => (div.data?.members ?? []).map((m) => ({
    key: m.roleKey, name: short(m.hire.displayName), role: m.title, category: m.hire.template.category, seed: m.hire.id, reportsTo: m.reportsTo,
    status: m.hire.activity, currentTask: m.hire.currentTaskTitle, href: `/team/${m.hire.id}`,
  })), [div.data]);

  if (div.error) return <Page><ErrorState error={div.error} onRetry={() => div.refetch()} /></Page>;
  const d = div.data;
  if (!d) return <Page wide><Skeleton className="h-24 rounded-lg" /><Skeleton className="mt-6 h-[440px] rounded-lg" /></Page>;
  const working = d.members.filter((m) => m.hire.activity === "working").length;
  const tab = search.get("tab") ?? (d.report && d.status === "completed" ? "report" : "overview");

  return (
    <Page wide>
      <Link href="/divisions" className="mb-5 inline-flex items-center gap-1.5 text-sm text-fg-subtle hover:text-fg"><ArrowLeft className="size-3.5" />Divisions</Link>
      <header className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 max-w-3xl">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="display text-2xl text-fg">{d.name}</h1>
            {d.status === "active" ? (working ? <Badge tone="accent"><LiveDot className="mr-0.5" />{working} working</Badge> : <Badge tone="success" dot>Active</Badge>) : d.status === "completed" ? <Badge tone="success" dot>Completed</Badge> : <Badge tone="neutral">{d.status === "paused" ? "Paused" : "Disbanded"}</Badge>}
          </div>
          <p className="mt-2 text-base leading-7 text-fg-muted">{d.goal}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {canManage && d.status === "active" && <Button onClick={() => pause.mutate("paused")} loading={pause.isPending}><CirclePause />Pause</Button>}
          {canRun && d.status !== "disbanded" && <Button variant="primary" onClick={() => { setGoal(""); setRerun(true); }}><Play />{d.status === "completed" ? "Give a new goal" : "Run again"}</Button>}
        </div>
      </header>

      <Card className="mt-6 grid grid-cols-2 gap-px overflow-hidden bg-border md:grid-cols-4 [&>*]:bg-surface">
        <div className="px-5 py-4"><p className="text-sm text-fg-subtle">Progress</p><p className="tnum mt-1 text-xl font-semibold text-fg">{d.progress.done}<span className="text-sm font-normal text-fg-subtle"> of {d.progress.total} tasks</span></p><Meter className="mt-2" tone="accent" value={d.progress.done} max={d.progress.total || 1} label="Tasks done" /></div>
        {money ? <div className="px-5 py-4"><p className="text-sm text-fg-subtle">Spend</p><p className="tnum mt-1 text-xl font-semibold text-fg">{kes(d.spentKes)}<span className="text-sm font-normal text-fg-subtle"> of {kes(d.budgetCapKes)}</span></p><Meter className="mt-2" value={d.spentKes} max={d.budgetCapKes} label="Budget used" /></div>
          : <div className="px-5 py-4"><p className="text-sm text-fg-subtle">Budget used</p><p className="tnum mt-1 text-xl font-semibold text-fg">{Math.round(d.budgetUsedPct)}%</p><Meter className="mt-2" value={d.budgetUsedPct} max={100} label="Budget used" /></div>}
        <div className="px-5 py-4"><p className="text-sm text-fg-subtle">Active time</p><p className="tnum mt-1 text-xl font-semibold text-fg">{hours(d.activeSeconds)}</p><p className="text-xs text-fg-subtle">across {d.members.length} agents</p></div>
        <div className="px-5 py-4"><p className="text-sm text-fg-subtle">Lead</p>{(() => { const lead = d.members.find((m) => m.reportsTo === null); return lead ? <Link href={`/team/${lead.hire.id}`} className="mt-1 flex items-center gap-2"><AgentPortrait seed={lead.hire.id} category={lead.hire.template.category} size={28} /><span><span className="block text-sm font-semibold text-fg">{short(lead.hire.displayName)}</span><span className="block text-xs text-fg-subtle">{lead.hire.template.name}</span></span></Link> : null; })()}</div>
      </Card>

      <Tabs value={tab} onValueChange={(v) => router.replace(`/divisions/${id}?tab=${v}`, { scroll: false })} className="mt-8">
        <TabsList>
          <TabsTrigger value="overview"><Network />Org chart & activity</TabsTrigger>
          <TabsTrigger value="tasks"><KanbanSquare />Tasks</TabsTrigger>
          <TabsTrigger value="report"><FileText />Report</TabsTrigger>
          <TabsTrigger value="runs"><Activity />Runs</TabsTrigger>
          <TabsTrigger value="memory"><Brain />What this division remembers</TabsTrigger>
          <TabsTrigger value="trail"><Footprints />Trail</TabsTrigger>
        </TabsList>
        <TabsContent value="overview" className="grid gap-6 pt-6 2xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
          <Card className="overflow-hidden">
            <CardHeader title="Org chart" description="Click anyone to open their page. Moving edges show active delegations." />
            <div className="dot-grid border-t border-border bg-bg/40"><OrgChart members={members} height={460} /></div>
          </Card>
          <Card className="flex max-h-[560px] flex-col">
            <CardHeader title="Live activity" description="Delegations, tool calls, messages and memory" actions={d.status === "active" ? <span className="flex items-center gap-1.5 text-xs text-fg-subtle"><LiveDot />Live</span> : undefined} />
            <div className="min-h-0 flex-1 overflow-y-auto border-t border-border px-4 pt-4 scrollbar-thin" aria-live="polite">
              <EventTimeline compactMode events={[...d.activity].reverse()} emptyText="No activity yet. Start a run to see the lead plan and delegate." />
            </div>
          </Card>
        </TabsContent>
        <TabsContent value="tasks" className="pt-6"><Kanban d={d} /></TabsContent>
        <TabsContent value="report" className="pt-6">
          {d.report ? <Report markdown={d.report} name={d.name} /> : (
            <Card><EmptyState icon={<FileText />} title="The report isn't ready yet" description={`When ${d.members.find((m) => m.reportsTo === null)?.hire.displayName ?? "the lead"} has reviewed everyone's work, the final brief appears here.`} /></Card>
          )}
        </TabsContent>
        <TabsContent value="runs" className="pt-6"><Card className="overflow-hidden"><RunsTable runs={d.runs} /></Card></TabsContent>
        <TabsContent value="memory" className="pt-6">
          <MemoryPanel query={{ scope: "division", scopeId: d.id }} scopeIds={[d.id]} description="The team's shared blackboard: decisions, facts and lessons every member can recall." />
        </TabsContent>
        <TabsContent value="trail" className="pt-6"><TrailTab query={{ divisionId: d.id }} subject={d.name} /></TabsContent>
      </Tabs>

      <Dialog open={rerun} onOpenChange={setRerun}>
        <DialogContent title={d.status === "completed" ? "Give the division a new goal" : "Run the division again"} description="The lead will re-plan, reuse what the team already knows and delegate new tasks."
          footer={<><Button onClick={() => setRerun(false)}>Cancel</Button><Button variant="primary" loading={run.isPending} onClick={() => run.mutate()}>Start run</Button></>}>
          <Textarea rows={5} aria-label="Goal" placeholder={d.goal} value={goal} onChange={(e) => setGoal(e.target.value)} />
          <p className="mt-2 text-xs text-fg-subtle">Leave empty to keep the current goal.{money ? ` Remaining budget: ${kes(d.budgetCapKes - d.spentKes)}.` : ""}</p>
        </DialogContent>
      </Dialog>
    </Page>
  );
}
