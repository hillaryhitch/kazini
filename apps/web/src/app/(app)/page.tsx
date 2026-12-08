"use client";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Network, Plus, ShieldCheck, UserPlus, Workflow } from "lucide-react";
import { api } from "@/lib/api";
import { qk, LIVE_MS, useHires } from "@/lib/queries";
import { useMe, Can, useCan } from "@/lib/permissions";
import { hoursNum, kes, kesCompact, num, relTime } from "@/lib/format";
import { DesktopAlert } from "@/components/kz/desktop";
import { Page, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/misc";
import { ErrorState, EmptyState } from "@/components/ui/states";
import { TwoSeriesChart } from "@/components/kz/charts";
import { AgentPortrait } from "@/components/kz/portrait";
import { ActorAvatar } from "@/components/kz/hire-portrait";
import { HireStateBadge, LiveDot } from "@/components/kz/status";
import type { Dashboard } from "@/lib/types";
import { UsageHome } from "./usage-home";
import { cn } from "@/lib/utils";

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? "Habari za asubuhi" : h < 17 ? "Habari za mchana" : "Habari za jioni";
}

function Stat({ label, children, sub, href, tone }: { label: string; children: React.ReactNode; sub?: React.ReactNode; href?: string; tone?: "warning" }) {
  const body = (
    <div className={cn("group flex h-full flex-col gap-1 px-5 py-4", href && "transition-colors hover:bg-surface-2/60")}>
      <p className="flex items-center justify-between text-sm text-fg-subtle">{label}{href && <ArrowUpRight className="size-3.5 opacity-0 transition-opacity group-hover:opacity-100" />}</p>
      <div className={cn("tnum text-2xl font-semibold tracking-tight text-fg", tone === "warning" && "text-warning")}>{children}</div>
      {sub && <p className="text-xs text-fg-subtle">{sub}</p>}
    </div>
  );
  return href ? <Link href={href} className="block">{body}</Link> : body;
}

function Headline({ d }: { d: Dashboard }) {
  const ratio = d.humanEquivalentKes ? d.spendKesThisMonth / d.humanEquivalentKes : 0;
  const delta = d.hoursLastMonth ? (d.hoursThisMonth - d.hoursLastMonth) / d.hoursLastMonth : 0;
  return (
    <Card className="grid grid-cols-2 gap-px overflow-hidden bg-border md:grid-cols-[1fr_1fr_1fr_1.6fr_1fr] [&>*]:bg-surface">
      <Stat label="Active hires" href="/team" sub={d.topHires[0] ? `${d.topHires[0].displayName} has worked the most` : "No hires yet"}>{d.activeHires}</Stat>
      <Stat label="Divisions working" href="/divisions" sub={<span className="flex items-center gap-1.5">{(d.runsInProgress ?? 1) > 0 && <LiveDot />}{d.runsInProgress !== undefined ? `${d.runsInProgress} runs in progress` : `${d.runsToday} runs today`}</span>}>{d.divisionsWorking}</Stat>
      {d.hoursLastMonth !== null
        ? <Stat label="Agent-hours this month" sub={<span className={delta >= 0 ? "text-success" : "text-danger"}>{delta >= 0 ? "+" : ""}{Math.round(delta * 100)}% vs last month</span>}>{hoursNum(d.hoursThisMonth)}</Stat>
        : <Stat label="Agent-hours, 30 days" sub={d.successRate30d != null ? `${Math.round(d.successRate30d)}% of runs succeeded` : `${d.runsToday} runs today`}>{hoursNum(d.hoursThisMonth)}</Stat>}
      <div className="col-span-2 flex flex-col gap-1 px-5 py-4 md:col-span-1">
        <p className="text-sm text-fg-subtle">Spend vs. human-equivalent</p>
        <p className="tnum text-2xl font-semibold tracking-tight text-fg">{kesCompact(d.spendKesThisMonth)}<span className="ml-2 text-base font-normal text-fg-subtle">of {kesCompact(d.humanEquivalentKes)}</span></p>
        <div className="mt-1 flex h-1.5 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--chart-2)_22%,transparent)]" aria-hidden>
          <span className="h-full rounded-full bg-accent" style={{ width: `${Math.max(2, ratio * 100)}%` }} />
        </div>
        <p className="text-xs text-fg-subtle"><span className="tnum">{num(d.hoursSaved)}</span> staff hours saved, about {Math.round((1 - ratio) * 100)}% less than doing it in-house</p>
      </div>
      <Stat label="Waiting for approval" href="/approvals" tone={d.pendingApprovals ? "warning" : undefined} sub={d.pendingApprovals ? "Agents are paused on these" : "Nothing needs you"}>{d.pendingApprovals}</Stat>
    </Card>
  );
}

function ActivityFeed({ d }: { d: Dashboard }) {
  return (
    <Card className="flex flex-col">
      <CardHeader title="Live activity" description="What your agents are doing" actions={<span className="flex items-center gap-1.5 text-xs text-fg-subtle"><LiveDot />Live</span>} />
      <ol className="flex-1 px-4 pb-2" aria-live="polite">
        {d.activity.slice(0, 9).map((a) => (
          <li key={a.id} className="flex gap-3 border-t border-border-subtle py-3 first:border-t-0 animate-fade-in">
            <ActorAvatar actor={a.actor} size={28} />
            <div className="min-w-0 flex-1 text-sm">
              <p className="text-fg-muted">{a.actor.kind === "system" ? a.summary : <><b className="font-medium text-fg">{a.actor.name}</b> {a.summary.charAt(0).toLowerCase() + a.summary.slice(1)}</>}</p>
              <p className="mt-0.5 flex items-center gap-1.5 text-xs text-fg-subtle">
                {a.ref && <Link href={refHref(a.ref)} className="truncate hover:text-fg hover:underline">{a.ref.name}</Link>}
                {a.ref && <span aria-hidden>·</span>}<time dateTime={a.at}>{relTime(a.at)}</time>
              </p>
            </div>
          </li>
        ))}
      </ol>
    </Card>
  );
}
function refHref(r: NonNullable<Dashboard["activity"][number]["ref"]>) {
  return r.kind === "hire" ? `/team/${r.id}` : r.kind === "division" ? `/divisions/${r.id}` : r.kind === "workflow" ? `/workflows/${r.id}` : r.kind === "approval" ? `/approvals?id=${r.id}` : `/runs/${r.id}`;
}

function WorkingNow() {
  const hires = useHires();
  const working = (hires.data ?? []).filter((h) => h.status === "active" && h.activity !== "idle");
  return (
    <Card>
      <CardHeader title="Working now" description={`${working.length} agents are on a task`} actions={<Button asChild variant="ghost" size="sm"><Link href="/team">My team</Link></Button>} />
      {hires.isLoading ? <div className="space-y-3 px-4 pb-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-10" />)}</div> : working.length === 0 ? (
        <EmptyState compact title="Everyone is free" description="Assign a task from My team or start a division." />
      ) : (
        <ul className="divide-y divide-border-subtle border-t border-border">
          {working.map((h) => (
            <li key={h.id}>
              <Link href={`/team/${h.id}`} className="flex items-center gap-3 px-4 py-2.5 hover:bg-surface-2/60">
                <AgentPortrait seed={h.id} category={h.template.category} size={32} name={h.displayName} />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-fg">{h.displayName} <span className="font-normal text-fg-subtle">{h.template.name}</span></p>
                  <p className="truncate text-xs text-fg-subtle">{h.currentTaskTitle}</p>
                </div>
                <HireStateBadge hire={h} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export default function HomePage() {
  const me = useMe();
  const dash = useQuery({ queryKey: qk.dashboard, queryFn: api.dashboard, refetchInterval: LIVE_MS });
  const d = dash.data;
  const benefits = useCan("benefits.view");
  if (!benefits) return <UsageHome firstName={me.user.name.split(" ")[0] ?? ""} dash={dash} />;
  const firstName = me.user.name.split(" ")[0];
  return (
    <Page>
      <PageHeader
        title={`${greeting()}, ${firstName}`}
        description={d ? <>{d.pendingApprovals ? <><Link href="/approvals" className="font-medium text-fg underline decoration-border-strong underline-offset-4 hover:decoration-fg">{d.pendingApprovals} requests</Link> are waiting for your decision. </> : null}Your team has worked {hoursNum(d.hoursThisMonth)} hours {d.hoursLastMonth !== null ? "this month" : "in the last 30 days"}; {kes(d.spendKesThisMonth)} spent this month.</> : "Loading your workspace…"}
        actions={
          <>
            <Can permission="workflows.edit"><Button asChild variant="secondary"><Link href="/workflows?new=1"><Workflow />New workflow</Link></Button></Can>
            <Can permission="divisions.create"><Button asChild variant="secondary"><Link href="/divisions/new"><Network />Start a division</Link></Button></Can>
            <Can permission="hires.create"><Button asChild variant="primary"><Link href="/hire"><UserPlus />Hire an agent</Link></Button></Can>
          </>
        }
      />
      <DesktopAlert />
      {dash.error ? <Card><ErrorState error={dash.error} onRetry={() => dash.refetch()} /></Card> : !d ? (
        <div className="space-y-6"><Skeleton className="h-[104px] rounded-lg" /><div className="grid gap-6 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]"><Skeleton className="h-[360px] rounded-lg" /><Skeleton className="h-[360px] rounded-lg" /></div></div>
      ) : (
        <div className="space-y-6">
          <Headline d={d} />
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
            <div className="space-y-6">
              <Card>
                <CardHeader title="Spend, last 30 days" description="What your AI team cost, against what the same hours would cost with staff" actions={<Button asChild variant="ghost" size="sm"><Link href="/billing">Billing</Link></Button>} />
                <div className="px-4 pb-4">
                  {d.spendSeries.length ? <TwoSeriesChart ariaLabel="Daily spend compared with human-equivalent cost" names={["Kazini spend", "Human-equivalent cost"]} data={d.spendSeries.map((p) => ({ date: p.date, a: p.chargeKes, b: p.humanEquivalentKes }))} />
                    : <EmptyState compact title="No spend to chart yet" description="Daily spend appears once agents have done billable work. Managers and admins see it here." />}
                </div>
              </Card>
              <WorkingNow />
            </div>
            <div className="space-y-6">
              <ActivityFeed d={d} />
              <QuickStart />
            </div>
          </div>
        </div>
      )}
    </Page>
  );
}

function QuickStart() {
  const items = [
    { href: "/hire", icon: UserPlus, title: "Hire an agent", text: "Vetted specialists, billed per active hour", perm: "hires.create" as const },
    { href: "/divisions/new", icon: Network, title: "Start a division", text: "A lead and specialists on one goal", perm: "divisions.create" as const },
    { href: "/workflows?new=1", icon: Plus, title: "New workflow", text: "Connect apps, agents and approvals", perm: "workflows.edit" as const },
    { href: "/approvals", icon: ShieldCheck, title: "Review approvals", text: "Decide what agents may send or change", perm: "approvals.decide" as const },
  ];
  return (
    <Card>
      <CardHeader title="Quick actions" />
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-b-lg border-t border-border bg-border">
        {items.map((i) => (
          <Can key={i.href} permission={i.perm} fallback={<div className="bg-surface p-3.5 opacity-50"><i.icon className="size-4 text-fg-subtle" /><p className="mt-2 text-sm font-medium">{i.title}</p><p className="text-xs text-fg-subtle">Not available for your role</p></div>}>
            <Link href={i.href} className="group bg-surface p-3.5 transition-colors hover:bg-surface-2/60">
              <i.icon className="size-4 text-accent-text" />
              <p className="mt-2 text-sm font-medium text-fg">{i.title}</p>
              <p className="text-xs text-fg-subtle">{i.text}</p>
            </Link>
          </Can>
        ))}
      </div>
    </Card>
  );
}
