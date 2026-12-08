"use client";
import { Suspense, useCallback, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { Search, X } from "lucide-react";
import { api } from "@/lib/api";
import { qk, useHires } from "@/lib/queries";
import type { TrailActorT, TrailEntry, TrailQuery } from "@/lib/types";
import { Page, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { TrailExport, TrailIntegrity, TrailTimeline } from "@/components/kz/trail";
import { TRAIL_KIND_OPTIONS } from "@/components/kz/trail-meta";

const KEYS = ["hireId", "divisionId", "workflowId", "runId", "kind", "actor", "from", "to", "q"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function TrailScreen() {
  const params = useSearchParams();
  const router = useRouter();
  const hires = useHires();
  const divisions = useQuery({ queryKey: qk.divisions, queryFn: api.divisions.list });
  const workflows = useQuery({ queryKey: qk.workflows, queryFn: api.workflows.list });
  const [items, setItems] = useState<TrailEntry[]>([]);
  const onItems = useCallback((x: TrailEntry[]) => setItems(x), []);
  const v = Object.fromEntries(KEYS.map((k) => [k, params.get(k) ?? ""])) as Record<(typeof KEYS)[number], string>;
  const [q, setQ] = useState(v.q);
  const [runId, setRunId] = useState(v.runId);
  const set = (patch: Partial<typeof v>) => {
    const next = new URLSearchParams();
    for (const k of KEYS) { const val = (patch[k] ?? v[k]).trim(); if (val && val !== "all") next.set(k, val); }
    router.replace(`/trail${next.toString() ? `?${next}` : ""}`, { scroll: false });
  };
  const query: TrailQuery = useMemo(() => ({
    ...(v.hireId ? { hireId: v.hireId } : {}), ...(v.divisionId ? { divisionId: v.divisionId } : {}), ...(v.workflowId ? { workflowId: v.workflowId } : {}),
    ...(v.runId ? { runId: v.runId } : {}), ...(v.kind ? { kind: v.kind } : {}), ...(v.actor ? { actor: v.actor as TrailActorT } : {}),
    ...(v.from ? { from: new Date(v.from + "T00:00:00").toISOString() } : {}), ...(v.to ? { to: new Date(new Date(v.to + "T00:00:00").getTime() + 864e5).toISOString() } : {}),
    ...(v.q ? { q: v.q } : {}),
  }), [v.hireId, v.divisionId, v.workflowId, v.runId, v.kind, v.actor, v.from, v.to, v.q]); // eslint-disable-line react-hooks/exhaustive-deps
  const active = KEYS.some((k) => v[k]);
  const runErr = runId && !UUID.test(runId.trim()) ? "Paste a full run id" : undefined;
  return (
    <Page wide>
      <PageHeader title="Agent trail" description="A complete, tamper-evident record of what agents did: every decision, tool call, request to a person, delegation and memory operation, in order. Separate from the audit log of human actions."
        actions={<><TrailIntegrity /><TrailExport query={{ from: query.from, to: query.to }} items={items} /></>} />
      <div className="mb-5 grid gap-2 rounded-lg border border-border bg-surface p-3 shadow-xs sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-[1.4fr_repeat(4,1fr)]">
        <form className="sm:col-span-2 lg:col-span-1" onSubmit={(e) => { e.preventDefault(); set({ q }); }}>
          <Field label="Search"><Input value={q} onChange={(e) => setQ(e.target.value)} onBlur={() => q !== v.q && set({ q })} placeholder="Summaries, e.g. slack or refund" leading={<Search />} /></Field>
        </form>
        <Field label="Agent"><Select value={v.hireId || "all"} onValueChange={(x) => set({ hireId: x })} options={[{ value: "all", label: "Any agent" }, ...(hires.data ?? []).map((h) => ({ value: h.id, label: h.displayName }))]} /></Field>
        <Field label="Division"><Select value={v.divisionId || "all"} onValueChange={(x) => set({ divisionId: x })} options={[{ value: "all", label: "Any division" }, ...(divisions.data ?? []).map((d) => ({ value: d.id, label: d.name }))]} /></Field>
        <Field label="Workflow"><Select value={v.workflowId || "all"} onValueChange={(x) => set({ workflowId: x })} options={[{ value: "all", label: "Any workflow" }, ...(workflows.data ?? []).map((w) => ({ value: w.id, label: w.name }))]} /></Field>
        <Field label="Kind"><Select value={v.kind || "all"} onValueChange={(x) => set({ kind: x })} options={[{ value: "all", label: "Every kind" }, ...TRAIL_KIND_OPTIONS]} /></Field>
        <Field label="Run" error={runErr}><Input value={runId} onChange={(e) => setRunId(e.target.value)} onBlur={() => !runErr && runId !== v.runId && set({ runId })} placeholder="Run id" spellCheck={false} className="font-mono text-[12px]" /></Field>
        <Field label="Actor"><Select value={v.actor || "all"} onValueChange={(x) => set({ actor: x })} options={[{ value: "all", label: "Anyone" }, { value: "agent", label: "Agents" }, { value: "human", label: "People" }, { value: "system", label: "System" }]} /></Field>
        <Field label="From"><Input type="date" className="tnum" value={v.from} max={v.to || undefined} onChange={(e) => set({ from: e.target.value })} /></Field>
        <Field label="To"><Input type="date" className="tnum" value={v.to} min={v.from || undefined} onChange={(e) => set({ to: e.target.value })} /></Field>
        <div className="flex items-end">{active && <Button variant="ghost" onClick={() => { setQ(""); setRunId(""); router.replace("/trail", { scroll: false }); }}><X />Clear filters</Button>}</div>
      </div>
      <TrailTimeline query={query} onItems={onItems} emptyText={active ? "Nothing matches these filters. Widen the dates or clear a filter." : undefined} />
    </Page>
  );
}

export default function TrailPage() {
  return <Suspense><TrailScreen /></Suspense>;
}
