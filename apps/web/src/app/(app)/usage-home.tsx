"use client";
/**
 * Home for managers, members and viewers: usage, not benefits. Their own runs and tasks, agent
 * hours used, and budget hours on the agents they work with. No money values (the api strips them).
 */
import Link from "next/link";
import type { UseQueryResult } from "@tanstack/react-query";
import { ArrowUpRight, Activity, ClipboardList, Hand, UserPlus, Workflow } from "lucide-react";
import { Can, useCan } from "@/lib/permissions";
import { useHires } from "@/lib/queries";
import { hoursNum, num, relTime } from "@/lib/format";
import { DesktopAlert } from "@/components/kz/desktop";
import { Page, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { AgentPortrait } from "@/components/kz/portrait";
import { RunStatusBadge, TASK_STATUS, HireStateBadge, LiveDot } from "@/components/kz/status";
import { BudgetHours } from "@/components/kz/usage";
import { KIND_ICON } from "@/components/kz/runs-table";
import type { Dashboard, TaskStatusT } from "@/lib/types";
import { cn } from "@/lib/utils";

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? "Habari za asubuhi" : h < 17 ? "Habari za mchana" : "Habari za jioni";
}

function Stat({ label, value, sub, href, tone }: { label: string; value: React.ReactNode; sub?: React.ReactNode; href?: string; tone?: "warning" }) {
  const body = (
    <div className={cn("group flex h-full flex-col gap-1 px-5 py-4", href && "transition-colors hover:bg-surface-2/60")}>
      <p className="flex items-center justify-between text-sm text-fg-subtle">{label}{href && <ArrowUpRight className="size-3.5 opacity-0 transition-opacity group-hover:opacity-100" />}</p>
      <div className={cn("tnum text-2xl font-semibold tracking-tight text-fg", tone === "warning" && "text-warning")}>{value}</div>
      {sub && <p className="text-xs text-fg-subtle">{sub}</p>}
    </div>
  );
  return href ? <Link href={href} className="block">{body}</Link> : body;
}

const TASK_ORDER: TaskStatusT[] = ["in_progress", "waiting_approval", "todo", "done", "failed", "cancelled"];

export function UsageHome({ firstName, dash }: { firstName: string; dash: UseQueryResult<Dashboard> }) {
  const d = dash.data;
  const u = d?.usage;
  const hires = useHires();
  const canRequest = useCan("hires.request");
  const canAssign = useCan("hires.assign");
  const tplOf = (id: string) => hires.data?.find((h) => h.id === id);
  const tasksOpen = u ? (u.myTasksByStatus.todo ?? 0) + (u.myTasksByStatus.in_progress ?? 0) + (u.myTasksByStatus.waiting_approval ?? 0) : 0;
  const tasksDone = u?.myTasksByStatus.done ?? 0;
  return (
    <Page>
      <PageHeader
        title={`${greeting()}, ${firstName}`}
        description={u ? <>You&apos;ve used <b className="font-medium text-fg">{hoursNum(u.myAgentHours30d)} agent-hours</b> across {num(u.myRuns30d)} runs in the last 30 days.{u.myRunsInProgress ? ` ${u.myRunsInProgress} still running.` : ""}</> : "Loading your workspace…"}
        actions={
          <>
            <Can permission="workflows.edit"><Button asChild variant="secondary"><Link href="/workflows?new=1"><Workflow />New workflow</Link></Button></Can>
            <Can permission="hires.request"><Button asChild variant="primary"><Link href="/hire"><UserPlus />Request an agent</Link></Button></Can>
          </>
        }
      />
      <DesktopAlert />
      {dash.error ? <Card><ErrorState error={dash.error} onRetry={() => dash.refetch()} /></Card> : !d || !u ? (
        <div className="space-y-6"><Skeleton className="h-[104px] rounded-lg" /><div className="grid gap-6 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]"><Skeleton className="h-[360px] rounded-lg" /><Skeleton className="h-[360px] rounded-lg" /></div></div>
      ) : (
        <div className="space-y-6">
          <Card className="grid grid-cols-2 gap-px overflow-hidden bg-border md:grid-cols-5 [&>*]:bg-surface">
            <Stat label="My runs, 30 days" href="/runs" value={num(u.myRuns30d)} sub={<span className="flex items-center gap-1.5">{u.myRunsInProgress > 0 && <LiveDot />}{u.myRunsInProgress} in progress</span>} />
            <Stat label="Agent-hours used" value={hoursNum(u.myAgentHours30d)} sub="Active time on your work" />
            <Stat label="My open tasks" value={num(tasksOpen)} sub={`${num(tasksDone)} done`} />
            <Stat label="Agents I work with" href="/team" value={num(u.hires.length)} sub={`${d.activeHires} active in the workspace`} />
            <Stat label="My requests" href="/requests" value={num(u.myPendingRequests)} sub={u.myPendingRequests ? "Waiting for an admin" : "Nothing pending"} tone={u.myPendingRequests ? "warning" : undefined} />
          </Card>

          <div className="grid gap-6 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
            <div className="space-y-6">
              <Card>
                <CardHeader title="Agents you work with" description="Budget shown in agent-hours for the current budget" actions={<Button asChild variant="ghost" size="sm"><Link href="/team">My team</Link></Button>} />
                {u.hires.length === 0 ? (
                  <EmptyState compact icon={<Hand />} title="No agents yet" description="Assign a task to someone on your team, or request an agent from the catalogue." action={<Can permission="hires.request"><Button asChild size="sm"><Link href="/hire">Browse the catalogue</Link></Button></Can>} />
                ) : (
                  <ul className="divide-y divide-border-subtle border-t border-border">
                    {u.hires.map((h) => {
                      const full = tplOf(h.id);
                      return (
                        <li key={h.id}>
                          <Link href={`/team/${h.id}`} className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 px-4 py-3 hover:bg-surface-2/60 sm:grid-cols-[auto_minmax(0,1fr)_200px]">
                            <AgentPortrait seed={h.id} category={full?.template.category ?? "research"} size={32} name={h.displayName} />
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium text-fg">{h.displayName} <span className="font-normal text-fg-subtle">{full?.template.name}</span></p>
                              <p className="text-xs text-fg-subtle">{full ? <HireStateBadge hire={full} /> : null}</p>
                            </div>
                            <BudgetHours className="col-span-2 sm:col-span-1" used={h.budgetHoursUsed} total={h.budgetHours} remaining={h.budgetHoursRemaining} />
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </Card>
              <Card>
                <CardHeader title="My recent runs" description="Tasks, divisions and workflows you started" actions={<Button asChild variant="ghost" size="sm"><Link href="/runs">All runs</Link></Button>} />
                {u.myRecentRuns.length === 0 ? <EmptyState compact icon={<Activity />} title="No runs yet" description="Assign a task to an agent to see it here." /> : (
                  <ul className="divide-y divide-border-subtle border-t border-border">
                    {u.myRecentRuns.slice(0, 8).map((r) => {
                      const Icon = KIND_ICON[r.kind];
                      return (
                        <li key={r.id}>
                          <Link href={`/runs/${r.id}`} className="flex items-center gap-3 px-4 py-2.5 hover:bg-surface-2/60">
                            <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-surface-2 text-fg-subtle"><Icon className="size-3.5" /></span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-sm font-medium text-fg">{r.taskTitle ?? r.refName}</span>
                              <span className="block truncate text-xs text-fg-subtle">{r.refName} · {relTime(r.startedAt ?? r.createdAt)}</span>
                            </span>
                            <RunStatusBadge status={r.status} />
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </Card>
            </div>
            <div className="space-y-6">
              <Card>
                <CardHeader title="My tasks" description="Everything you've asked agents to do" />
                <div className="space-y-2.5 px-4 pb-4">
                  {TASK_ORDER.map((s) => {
                    const n = u.myTasksByStatus[s] ?? 0;
                    const total = Object.values(u.myTasksByStatus).reduce((a, b) => a + (b ?? 0), 0) || 1;
                    return (
                      <div key={s} className="grid grid-cols-[120px_minmax(0,1fr)_32px] items-center gap-3 text-sm">
                        <span className="text-fg-muted">{TASK_STATUS[s].label}</span>
                        <span className="h-1.5 overflow-hidden rounded-full bg-surface-3"><span className={cn("block h-full rounded-full", s === "done" ? "bg-success" : s === "failed" ? "bg-danger" : s === "waiting_approval" ? "bg-warning" : "bg-accent")} style={{ width: `${(n / total) * 100}%` }} /></span>
                        <span className="tnum text-right text-fg">{n}</span>
                      </div>
                    );
                  })}
                </div>
              </Card>
              <Card>
                <CardHeader title="Quick actions" />
                <div className="grid grid-cols-2 gap-px overflow-hidden rounded-b-lg border-t border-border bg-border">
                  {[
                    { href: "/hire", icon: UserPlus, title: canRequest ? "Request an agent" : "Browse the catalogue", text: canRequest ? "Ask an admin to hire from the catalogue" : "See who's available to hire" },
                    { href: "/requests", icon: ClipboardList, title: "My requests", text: "See what's approved or pending" },
                    { href: "/team", icon: Hand, title: canAssign ? "Assign a task" : "My team", text: canAssign ? "Give work to an agent on your team" : "See what your agents are doing" },
                    { href: "/runs", icon: Activity, title: "Runs", text: "Every task, division and workflow run" },
                  ].map((i) => (
                    <Link key={i.href} href={i.href} className="group bg-surface p-3.5 transition-colors hover:bg-surface-2/60">
                      <i.icon className="size-4 text-accent-text" />
                      <p className="mt-2 text-sm font-medium text-fg">{i.title}</p>
                      <p className="text-xs text-fg-subtle">{i.text}</p>
                    </Link>
                  ))}
                </div>
              </Card>
            </div>
          </div>
        </div>
      )}
    </Page>
  );
}
