"use client";
import { BudgetHours } from "@/components/kz/usage";
import Link from "next/link";
import { useMemo, useState } from "react";
import { Search, Star, UserPlus, Users } from "lucide-react";
import { LIVE_MS } from "@/lib/queries";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { hours, kes } from "@/lib/format";
import { useCan, Can } from "@/lib/permissions";
import { Page, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Segmented, Skeleton } from "@/components/ui/misc";
import { EmptyState, ErrorState, Meter } from "@/components/ui/states";
import { AgentPortrait } from "@/components/kz/portrait";
import { HireStateBadge } from "@/components/kz/status";
import { Badge } from "@/components/ui/badge";

type Filter = "all" | "working" | "paused" | "released";

export default function TeamPage() {
  const hires = useQuery({ queryKey: ["hires"], queryFn: api.hires.list, refetchInterval: LIVE_MS });
  const divisions = useQuery({ queryKey: ["divisions"], queryFn: api.divisions.list });
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const list = useMemo(() => (hires.data ?? []).filter((h) => {
    if (filter === "working" && !(h.status === "active" && h.activity !== "idle")) return false;
    if (filter === "paused" && h.status !== "paused") return false;
    if (filter === "released" ? h.status !== "released" : filter === "all" && h.status === "released") return false;
    const term = q.trim().toLowerCase();
    return !term || `${h.displayName} ${h.template.name}`.toLowerCase().includes(term);
  }), [hires.data, filter, q]);
  const divName = (id: string | null) => divisions.data?.find((d) => d.id === id)?.name;
  const money = useCan("benefits.view");

  return (
    <Page>
      <PageHeader title="My team" description={money ? "Everyone you've hired, what they're doing and what they cost." : "Your organisation's agents, what they're doing and how much of their budget hours they've used."}
        actions={<Can permission="hires.create" fallback={<Can permission="hires.request"><Button asChild variant="primary"><Link href="/hire"><UserPlus />Request an agent</Link></Button></Can>}><Button asChild variant="primary"><Link href="/hire"><UserPlus />Hire an agent</Link></Button></Can>} />
      <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center">
        <Segmented label="Filter hires" value={filter} onChange={setFilter} options={[{ value: "all", label: "Current" }, { value: "working", label: "Working" }, { value: "paused", label: "Paused" }, { value: "released", label: "Released" }]} />
        <div className="sm:ml-auto sm:w-64"><Input aria-label="Search team" placeholder="Search by name or role" leading={<Search />} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      </div>
      <Card className="overflow-hidden">
        {hires.error ? <ErrorState error={hires.error} onRetry={() => hires.refetch()} /> : hires.isLoading ? (
          <div className="space-y-2 p-4">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-11" />)}</div>
        ) : list.length === 0 ? (
          <EmptyState icon={<Users />} title={filter === "all" && !q ? "No one on your team yet" : "No hires match"} description={filter === "all" && !q ? "Hire your first agent from the catalogue. It takes a minute." : "Try another filter."} action={filter === "all" && !q ? <Button asChild variant="primary" size="sm"><Link href="/hire">Browse talent</Link></Button> : undefined} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs text-fg-subtle">
                  <th className="px-4 py-2.5 font-medium">Agent</th>
                  <th className="px-3 py-2.5 font-medium">Status</th>
                  <th className="px-3 py-2.5 font-medium">Working on</th>
                  <th className="px-3 py-2.5 text-right font-medium">Hours</th>
                  <th className="w-[200px] px-3 py-2.5 font-medium">{money ? "Spend vs budget" : "Budget hours"}</th>
                  <th className="px-4 py-2.5 text-right font-medium">Rating</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {list.map((h) => (
                  <tr key={h.id} className="group relative hover:bg-surface-2/60">
                    <td className="px-4 py-2.5">
                      <Link href={`/team/${h.id}`} className="flex items-center gap-3 after:absolute after:inset-0">
                        <AgentPortrait seed={h.id} category={h.template.category} size={32} name={h.displayName} />
                        <span className="min-w-0">
                          <span className="block font-medium text-fg">{h.displayName}</span>
                          <span className="block truncate text-xs text-fg-subtle">{h.template.name}{h.divisionId && divName(h.divisionId) ? ` in ${divName(h.divisionId)}` : ""}</span>
                        </span>
                      </Link>
                    </td>
                    <td className="px-3 py-2.5"><span className="flex items-center gap-1.5"><HireStateBadge hire={h} />{h.autoApprove && <Badge tone="outline">Auto-approve</Badge>}</span></td>
                    <td className="max-w-[260px] truncate px-3 py-2.5 text-fg-muted">{h.currentTaskTitle ?? <span className="text-fg-subtle">Nothing assigned</span>}</td>
                    <td className="tnum px-3 py-2.5 text-right text-fg-muted">{hours(h.activeSeconds)}</td>
                    <td className="px-3 py-2.5">
                      {money ? (<>
                        <Meter value={h.spentKes} max={h.budgetCapKes} label={`${h.displayName} budget used`} />
                        <p className="tnum mt-1 text-xs text-fg-subtle"><span className="text-fg-muted">{kes(h.spentKes)}</span> of {kes(h.budgetCapKes)}</p>
                      </>) : <BudgetHours used={h.budgetHoursUsed} total={h.budgetHours} remaining={h.budgetHoursRemaining} />}
                    </td>
                    <td className="tnum px-4 py-2.5 text-right text-fg-muted">{h.rating ? <span className="inline-flex items-center gap-1"><Star className="size-3 fill-current text-warning" />{h.rating.toFixed(1)}</span> : <span className="text-fg-subtle">New</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </Page>
  );
}
