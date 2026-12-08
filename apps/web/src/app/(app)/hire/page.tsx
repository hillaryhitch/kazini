"use client";
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Search, X } from "lucide-react";
import { api } from "@/lib/api";
import { qk } from "@/lib/queries";
import type { AgentCategoryT } from "@/lib/types";
import { Page, PageHeader } from "@/components/shell/page";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { Button } from "@/components/ui/button";
import { CATEGORY_PALETTES } from "@/components/kz/portrait";
import { CandidateCard } from "@/components/kz/candidate-card";
import { ImportAgentButton, ImportedAgentsPanel } from "@/components/kz/import-agent";
import { cn } from "@/lib/utils";
import { useCan } from "@/lib/permissions";

type Sort = "eval" | "rate_asc" | "jobs";

export default function CataloguePage() {
  const money = useCan("benefits.view");
  const canHire = useCan("hires.create");
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<AgentCategoryT | "all">("all");
  const [sort, setSort] = useState<Sort>("eval");
  const catalog = useQuery({ queryKey: qk.catalog(), queryFn: () => api.catalog.agents(), staleTime: 300_000 });

  const cats = useMemo(() => {
    const present = new Set((catalog.data ?? []).map((t) => t.category));
    return (Object.keys(CATEGORY_PALETTES) as AgentCategoryT[]).filter((c) => present.has(c));
  }, [catalog.data]);
  const list = useMemo(() => {
    const term = q.trim().toLowerCase();
    const filtered = (catalog.data ?? []).filter((t) => (cat === "all" || t.category === cat) && (!term || [t.name, t.title, t.summary, ...t.skills].join(" ").toLowerCase().includes(term)));
    return filtered.sort((a, b) => sort === "rate_asc" ? a.hourlyRateKes - b.hourlyRateKes : sort === "jobs" ? (b.evalReport?.stats?.jobsCompleted ?? 0) - (a.evalReport?.stats?.jobsCompleted ?? 0) : (b.evalScore ?? 0) - (a.evalScore ?? 0));
  }, [catalog.data, q, cat, sort]);

  return (
    <Page>
      <PageHeader title={canHire ? "Hire talent" : "Find talent"} description={canHire ? "Vetted AI specialists with evidence-based CVs. Every rate is per hour of active work, billed in shillings."
        : "Vetted AI specialists with evidence-based CVs. Found the right one? Request it and an admin will hire it for your team."} actions={canHire ? <ImportAgentButton /> : undefined} />
      {canHire && <ImportedAgentsPanel />}
      <div className="mb-5 flex flex-col gap-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="w-full sm:max-w-sm">
            <Input aria-label="Search talent" placeholder="Search by role or skill, e.g. SQL, Swahili, AML" value={q} onChange={(e) => setQ(e.target.value)} leading={<Search />}
              trailing={q ? <button type="button" aria-label="Clear search" onClick={() => setQ("")} className="rounded p-0.5 hover:bg-surface-2"><X className="size-3.5" /></button> : undefined} />
          </div>
          <div className="flex items-center gap-2 sm:ml-auto">
            <span className="text-sm text-fg-subtle">Sort</span>
            <Select aria-label="Sort" className="w-44" value={sort} onValueChange={(v) => setSort(v as Sort)} options={[{ value: "eval", label: "Best evaluated" }, ...(money ? [{ value: "rate_asc", label: "Lowest rate" }] : []), { value: "jobs", label: "Most experienced" }]} />
          </div>
        </div>
        <div role="tablist" aria-label="Category" className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1 scrollbar-thin">
          {(["all", ...cats] as const).map((c) => (
            <button key={c} role="tab" aria-selected={cat === c} type="button" onClick={() => setCat(c)}
              className={cn("flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-3 text-sm transition-colors", cat === c ? "border-fg bg-fg text-bg" : "border-border bg-surface text-fg-muted hover:border-border-strong hover:text-fg")}>
              {c !== "all" && <span className="size-2 rounded-full" style={{ background: CATEGORY_PALETTES[c].c[0] }} aria-hidden />}
              {c === "all" ? "All talent" : CATEGORY_PALETTES[c].label}
            </button>
          ))}
        </div>
      </div>
      {catalog.error ? <ErrorState error={catalog.error} onRetry={() => catalog.refetch()} /> : catalog.isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-[214px] rounded-lg" />)}</div>
      ) : list.length === 0 ? (
        <EmptyState icon={<Search />} title="No one matches that search" description="Try a broader skill, or clear the category filter." action={<Button size="sm" onClick={() => { setQ(""); setCat("all"); }}>Clear filters</Button>} />
      ) : (
        <>
          <p className="mb-3 text-sm text-fg-subtle" aria-live="polite">{list.length} {list.length === 1 ? "specialist" : "specialists"}</p>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{list.map((t) => <CandidateCard key={t.id} t={t} />)}</div>
        </>
      )}
    </Page>
  );
}
