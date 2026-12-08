"use client";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { Plus, Users } from "lucide-react";
import { api } from "@/lib/api";
import { qk, LIVE_MS, useHires } from "@/lib/queries";
import { Can, useCan } from "@/lib/permissions";
import { kes, relTime } from "@/lib/format";
import type { Division } from "@/lib/types";
import { TemplateCard } from "@/components/kz/division-template-card";
import { Page, PageHeader, Section } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/misc";
import { EmptyState, ErrorState, Meter } from "@/components/ui/states";
import { AgentPortrait } from "@/components/kz/portrait";
import { LiveDot } from "@/components/kz/status";

const STATUS = { active: { label: "Working", tone: "accent" }, paused: { label: "Paused", tone: "neutral" }, completed: { label: "Completed", tone: "success" }, disbanded: { label: "Disbanded", tone: "outline" } } as const;

function DivisionCard({ d }: { d: Division }) {
  const money = useCan("benefits.view");
  const hires = useHires();
  const members = d.structure.roles.map((r) => hires.data?.find((h) => h.id === r.hireId)).filter(Boolean);
  const s = STATUS[d.status];
  return (
    <Link href={`/divisions/${d.id}`} className="group flex flex-col rounded-lg border border-border bg-surface p-4 shadow-xs transition-[border,box-shadow] hover:border-border-strong hover:shadow-md">
      <div className="flex items-start justify-between gap-3">
        <p className="text-md font-semibold text-fg">{d.name}</p>
        <Badge tone={s.tone}>{d.status === "active" ? <LiveDot className="mr-0.5" /> : null}{s.label}</Badge>
      </div>
      <p className="mt-1.5 line-clamp-2 text-sm text-fg-subtle">{d.goal}</p>
      <div className="mt-4 flex items-center justify-between">
        <div className="flex -space-x-1.5">{members.slice(0, 6).map((h) => <AgentPortrait key={h!.id} seed={h!.id} category={h!.template.category} size={26} ring name={h!.displayName} />)}</div>
        <span className="tnum text-xs text-fg-subtle">{d.progress.done} of {d.progress.total} tasks done</span>
      </div>
      <div className="mt-4 border-t border-border-subtle pt-3">
        {money ? <Meter value={d.spentKes} max={d.budgetCapKes} label="Budget used" /> : <Meter value={d.budgetUsedPct} max={100} label="Budget used" />}
        <p className="tnum mt-1.5 flex justify-between text-xs text-fg-subtle">{money ? <span><span className="text-fg-muted">{kes(d.spentKes)}</span> of {kes(d.budgetCapKes)}</span> : <span><span className="text-fg-muted">{Math.round(d.budgetUsedPct)}%</span> of budget used</span>}<span>Updated {relTime(d.updatedAt)}</span></p>
      </div>
    </Link>
  );
}

export default function DivisionsPage() {
  const divisions = useQuery({ queryKey: qk.divisions, queryFn: api.divisions.list, refetchInterval: LIVE_MS });
  const templates = useQuery({ queryKey: qk.divisionTemplates, queryFn: api.catalog.divisions });
  const active = (divisions.data ?? []).filter((d) => d.status !== "disbanded");
  return (
    <Page>
      <PageHeader title="Divisions" description="Teams of agents with a lead, one goal and one budget. The lead plans, delegates, reviews and reports back."
        actions={<Can permission="divisions.create"><div className="flex gap-2"><Button asChild><Link href="/divisions/build"><Users />Build your own</Link></Button><Button asChild variant="primary"><Link href="/divisions/new"><Plus />Start a division</Link></Button></div></Can>} />
      <div className="space-y-10">
        <Section title="Your divisions">
          {divisions.error ? <ErrorState error={divisions.error} onRetry={() => divisions.refetch()} /> : divisions.isLoading ? (
            <div className="grid gap-4 md:grid-cols-2">{[0, 1].map((i) => <Skeleton key={i} className="h-48 rounded-lg" />)}</div>
          ) : active.length === 0 ? (
            <Card><EmptyState icon={<Users />} title="No divisions yet" description="Start one from a template below. All role agents are hired for you." /></Card>
          ) : <div className="grid gap-4 md:grid-cols-2">{active.map((d) => <DivisionCard key={d.id} d={d} />)}</div>}
        </Section>
        <Section title="Templates" description="Proven team shapes. You can change roles before starting.">
          {templates.isLoading ? <div className="grid gap-4 lg:grid-cols-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-72 rounded-lg" />)}</div> :
            <div className="grid gap-4 lg:grid-cols-3">{(templates.data ?? []).map((t) => <TemplateCard key={t.id} t={t} />)}</div>}
        </Section>
      </div>
    </Page>
  );
}
