"use client";
/**
 * Run artifacts (ARCHITECTURE section on artifacts): cited reports, market maps, simulations,
 * learning plans and digests. Content is JSON text (or markdown); it is parsed defensively and
 * agent output is never rendered as HTML.
 */
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Download, ExternalLink, FileText, FlaskConical, GraduationCap, Map as MapIcon, Table2 } from "lucide-react";
import { api } from "@/lib/api";
import { dateShort, pct, relTime } from "@/lib/format";
import type { Artifact, LearningPlan, MapCell, MarketMap, SimulationModel } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Meter } from "@/components/ui/states";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/misc";
import { cn } from "@/lib/utils";

export function Markdown({ children }: { children: string }) {
  return (
    <article className="prose-kz">
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{ a: ({ href, children: c }) => <a href={href} rel="noopener noreferrer nofollow" target="_blank">{c}</a> }}>{children}</ReactMarkdown>
    </article>
  );
}

export function parseContent<T>(a: Artifact): T | null {
  try { return JSON.parse(a.content) as T; } catch { return null; }
}

function download(a: Artifact) {
  const isJson = a.kind !== "report" && a.kind !== "digest";
  const blob = new Blob([a.content], { type: isJson ? "application/json" : "text/markdown" });
  const url = URL.createObjectURL(blob);
  const el = document.createElement("a");
  el.href = url; el.download = `${a.name.replace(/[^\w.-]+/g, "-").toLowerCase()}.${isJson ? "json" : "md"}`; el.click();
  URL.revokeObjectURL(url);
}

const KIND_LABEL: Record<Artifact["kind"], string> = {
  report: "Report", "market-map": "Market map", comparison: "Comparison", simulation: "Simulation", "learning-plan": "Learning plan",
  lesson: "Lesson", "quiz-result": "Quiz result", digest: "Digest", data: "Data",
};
export const artifactKindLabel = (k: Artifact["kind"]) => KIND_LABEL[k] ?? k;

// ---------------------------------------------------------------- market map
function Source({ cell }: { cell: MapCell }) {
  let host = cell.source;
  try { host = new URL(cell.source).hostname.replace(/^www\./, ""); } catch { /* keep raw */ }
  return (
    <a href={cell.source} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1 text-2xs text-accent-text underline-offset-2 hover:underline" title={`Retrieved ${cell.retrieved}`}>
      {host}<ExternalLink className="size-2.5" /><span className="text-fg-faint">{cell.retrieved}</span>
    </a>
  );
}
const SEGMENT_TONE = { direct: "bg-accent", adjacent: "bg-warning", emerging: "bg-info" } as const;
const FEATURE_LABEL = { yes: "Yes", partial: "Partial", no: "No", unknown: "Unknown" } as const;
const FEATURE_TONE = { yes: "success", partial: "warning", no: "neutral", unknown: "outline" } as const;

export function MarketMapView({ map }: { map: MarketMap }) {
  const compare = useMemo(() => map.features.map((f) => ({ feature: f, by: map.comparison.map((c) => ({ company: c.company, cell: c.cells.find((x) => x.feature === f) })) })), [map]);
  return (
    <Tabs defaultValue="quadrant" data-testid="market-map">
      <TabsList>
        <TabsTrigger value="quadrant"><MapIcon className="size-3.5" />Map</TabsTrigger>
        <TabsTrigger value="grid"><Table2 className="size-3.5" />Company grid</TabsTrigger>
        <TabsTrigger value="features">Features</TabsTrigger>
      </TabsList>

      <TabsContent value="quadrant" className="mt-4">
        <div className="grid gap-6 lg:grid-cols-[minmax(0,420px)_1fr]">
          <div>
            <div className="relative aspect-square w-full rounded-lg border border-border bg-surface-2" role="img" aria-label={`Market map of ${map.market}: ${map.companies.map((c) => c.name).join(", ")}`}>
              <div className="absolute inset-x-0 top-1/2 border-t border-dashed border-border" /><div className="absolute inset-y-0 left-1/2 border-l border-dashed border-border" />
              {map.companies.map((c) => (
                <div key={c.name} className="absolute -translate-x-1/2 -translate-y-1/2" style={{ left: `${Math.min(94, Math.max(6, c.x))}%`, top: `${100 - Math.min(94, Math.max(6, c.y))}%` }} title={`${c.name} (${c.segment})`}>
                  <span className={cn("block size-3 rounded-full ring-2 ring-surface", SEGMENT_TONE[c.segment])} />
                  <span className="absolute left-3.5 top-1/2 -translate-y-1/2 whitespace-nowrap text-2xs font-medium text-fg">{c.name}</span>
                </div>
              ))}
            </div>
            <div className="mt-1.5 flex justify-between text-2xs text-fg-subtle"><span>{map.axes.x.low}</span><span className="font-medium text-fg-muted">{map.axes.x.label}</span><span>{map.axes.x.high}</span></div>
            <p className="mt-1 text-center text-2xs text-fg-subtle">Vertical: {map.axes.y.label} ({map.axes.y.low} to {map.axes.y.high})</p>
          </div>
          <div className="space-y-3 text-sm">
            <p className="text-fg-muted">Positions are the agent&apos;s judgement from the cited pages, as of {map.asOf}. They are a starting point for a conversation, not a measurement.</p>
            <ul className="flex flex-wrap gap-3 text-xs text-fg-subtle">
              {(["direct", "adjacent", "emerging"] as const).map((s) => <li key={s} className="flex items-center gap-1.5"><span className={cn("size-2.5 rounded-full", SEGMENT_TONE[s])} />{s.charAt(0).toUpperCase() + s.slice(1)}</li>)}
            </ul>
          </div>
        </div>
      </TabsContent>

      <TabsContent value="grid" className="mt-4">
        <div className="overflow-x-auto rounded-lg border border-border scrollbar-thin">
          <table className="w-full min-w-[720px] text-left text-sm">
            <thead className="bg-surface-2 text-xs text-fg-subtle"><tr>{["Company", "Positioning", "Products", "Pricing", "Funding", "News"].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}</tr></thead>
            <tbody className="divide-y divide-border align-top">
              {map.companies.map((c) => (
                <tr key={c.name}>
                  <td className="px-3 py-2.5"><a href={c.url} target="_blank" rel="noopener noreferrer nofollow" className="font-medium text-fg hover:underline">{c.name}</a><div><Badge tone="outline">{c.segment}</Badge></div></td>
                  <Cells cells={[c.positioning]} />
                  <Cells cells={c.products} />
                  <Cells cells={[c.pricing]} />
                  <Cells cells={[c.funding]} />
                  <Cells cells={c.news} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-fg-subtle">Every cell links to the page it came from and shows the date it was retrieved. &quot;not public&quot; means the company does not publish it.</p>
      </TabsContent>

      <TabsContent value="features" className="mt-4">
        <div className="overflow-x-auto rounded-lg border border-border scrollbar-thin">
          <table className="w-full min-w-[520px] text-left text-sm">
            <thead className="bg-surface-2 text-xs text-fg-subtle"><tr><th className="px-3 py-2 font-medium">Feature</th>{map.comparison.map((c) => <th key={c.company} className="px-3 py-2 font-medium">{c.company}</th>)}</tr></thead>
            <tbody className="divide-y divide-border">
              {compare.map((row) => (
                <tr key={row.feature}>
                  <th scope="row" className="px-3 py-2 font-medium text-fg">{row.feature}</th>
                  {row.by.map(({ company, cell }) => (
                    <td key={company} className="px-3 py-2">{cell ? <div className="space-y-0.5"><Badge tone={FEATURE_TONE[cell.value]}>{FEATURE_LABEL[cell.value]}</Badge><div><Source cell={{ value: cell.value, source: cell.source, retrieved: cell.retrieved }} /></div></div> : <span className="text-fg-faint">-</span>}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </TabsContent>
    </Tabs>
  );
}
function Cells({ cells }: { cells: MapCell[] }) {
  return (
    <td className="max-w-[220px] px-3 py-2.5">
      <ul className="space-y-1.5">{cells.map((c, i) => <li key={i}><p className="text-fg-muted">{c.value}</p><Source cell={c} /></li>)}</ul>
    </td>
  );
}

// ---------------------------------------------------------------- simulation
const fmt = (n: number | undefined) => (n == null ? "n/a" : Number.isInteger(n) ? String(n) : n.toFixed(1));
export function SimulationView({ model }: { model: SimulationModel }) {
  const r = model.results;
  const cases: Array<[string, number | undefined, string]> = [["Worst case (P10)", r.worstP10, "text-danger"], ["Base case (median)", r.baseP50, "text-fg"], ["Best case (P90)", r.bestP90, "text-success"]];
  const swings = r.sensitivity ?? [];
  const maxSwing = Math.max(0.0001, ...swings.map((s) => Math.abs(s.swing)));
  return (
    <div className="space-y-5" data-testid="simulation-view">
      <p className="rounded-lg border border-warning/30 bg-warning-soft px-3 py-2 text-sm text-fg">
        {model.note ?? "A conditional projection from the stated assumptions, not a forecast."}
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        {cases.map(([label, v, tone]) => (
          <div key={label} className="rounded-lg border border-border bg-surface p-4"><p className="text-xs text-fg-subtle">{label}</p><p className={cn("tnum mt-1 text-2xl font-semibold", tone)}>{fmt(v)}</p></div>
        ))}
      </div>
      {r.probBelowCurrentRevenue != null && <p className="text-sm text-fg-muted">Share of simulated outcomes below current revenue: <strong className="text-fg">{pct(r.probBelowCurrentRevenue)}</strong></p>}
      <div>
        <h4 className="mb-2 text-sm font-semibold text-fg">Assumptions</h4>
        <div className="overflow-x-auto rounded-lg border border-border scrollbar-thin">
          <table className="w-full min-w-[560px] text-left text-sm">
            <thead className="bg-surface-2 text-xs text-fg-subtle"><tr>{["Input", "Type", "Base", "Range", "Source"].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}</tr></thead>
            <tbody className="divide-y divide-border">
              {model.assumptions.map((a) => (
                <tr key={a.name}><td className="px-3 py-2 text-fg">{a.name}</td><td className="px-3 py-2"><Badge tone={a.kind === "data" ? "success" : "warning"}>{a.kind === "data" ? "Data" : "Assumption"}</Badge></td><td className="tnum px-3 py-2">{a.base}</td><td className="tnum px-3 py-2">{a.low} to {a.high}</td><td className="px-3 py-2 text-fg-subtle">{a.source}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {swings.length > 0 && (
        <div>
          <h4 className="mb-2 text-sm font-semibold text-fg">Sensitivity</h4>
          <ul className="space-y-2">{swings.map((s) => (
            <li key={s.input} className="grid grid-cols-[minmax(0,200px)_1fr_56px] items-center gap-3 text-sm"><span className="truncate text-fg-muted">{s.input}</span><Meter value={Math.abs(s.swing)} max={maxSwing} tone="accent" label={`${s.input} swing`} /><span className="tnum text-right text-fg-subtle">{fmt(s.swing)}</span></li>
          ))}</ul>
        </div>
      )}
      <details className="rounded-lg border border-border bg-surface-2 p-3 text-sm">
        <summary className="cursor-pointer font-medium text-fg">Model and inputs (re-runnable, seed {model.seed})</summary>
        <pre className="mt-2 overflow-x-auto font-mono text-xs text-fg-muted scrollbar-thin">{model.code}</pre>
        <pre className="mt-2 overflow-x-auto font-mono text-xs text-fg-muted scrollbar-thin">{JSON.stringify(model.inputs, null, 2)}</pre>
      </details>
    </div>
  );
}

// ---------------------------------------------------------------- learning plan
export function LearningPlanView({ plan }: { plan: LearningPlan }) {
  const done = plan.modules.filter((m) => m.status === "done").length;
  const avg = plan.modules.length ? plan.modules.reduce((a, m) => a + m.mastery, 0) / plan.modules.length : 0;
  return (
    <div className="space-y-4" data-testid="learning-plan">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm text-fg-muted">
        <span><strong className="text-fg">{plan.skill}</strong>: {plan.goal}</span>
        <span>Level: {plan.level}</span><span>{plan.hoursPerWeek} h/week</span>
        <span className="tnum">{done} of {plan.modules.length} modules done, mastery {Math.round(avg)}%</span>
      </div>
      <ol className="space-y-2">
        {plan.modules.map((m, i) => (
          <li key={m.id} className="rounded-lg border border-border bg-surface p-3">
            <div className="flex items-center gap-2"><span className="tnum text-xs text-fg-faint">{i + 1}</span><p className="flex-1 text-sm font-medium text-fg">{m.title}</p><Badge tone={m.status === "done" ? "success" : m.status === "learning" ? "accent" : "neutral"}>{m.status === "todo" ? "To do" : m.status === "learning" ? "Learning" : "Done"}</Badge></div>
            <p className="mt-1 text-xs text-fg-subtle">{m.outcome}</p>
            <Meter value={m.mastery} max={100} tone="accent" className="mt-2" label={`${m.title} mastery`} />
          </li>
        ))}
      </ol>
      {plan.reviewQueue.length > 0 && (
        <div><h4 className="mb-1.5 text-sm font-semibold text-fg">Spaced review queue</h4>
          <ul className="space-y-1 text-sm text-fg-muted">{plan.reviewQueue.map((r, i) => <li key={i} className="flex justify-between gap-3"><span>{r.topic}</span><span className="tnum text-fg-subtle">{dateShort(r.dueAt)}</span></li>)}</ul></div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- dispatcher
export function ArtifactBody({ artifact }: { artifact: Artifact }) {
  switch (artifact.kind) {
    case "market-map": case "comparison": {
      const m = parseContent<MarketMap>(artifact);
      return m?.companies ? <MarketMapView map={m} /> : <Markdown>{artifact.content}</Markdown>;
    }
    case "simulation": {
      const m = parseContent<SimulationModel>(artifact);
      return m?.assumptions ? <SimulationView model={m} /> : <Markdown>{artifact.content}</Markdown>;
    }
    case "learning-plan": {
      const p = parseContent<LearningPlan>(artifact);
      return p?.modules ? <LearningPlanView plan={p} /> : <Markdown>{artifact.content}</Markdown>;
    }
    case "data": return <pre className="overflow-x-auto rounded-lg border border-border bg-surface-2 p-3 font-mono text-xs text-fg-muted scrollbar-thin">{artifact.content}</pre>;
    default: return <Markdown>{artifact.content}</Markdown>;
  }
}

export function ArtifactCard({ artifact }: { artifact: Artifact }) {
  const Icon = artifact.kind === "simulation" ? FlaskConical : artifact.kind === "learning-plan" ? GraduationCap : artifact.kind === "market-map" || artifact.kind === "comparison" ? MapIcon : FileText;
  return (
    <Card data-testid="artifact-card">
      <CardHeader
        title={<span className="flex items-center gap-2"><Icon className="size-4 text-fg-subtle" />{artifact.name}</span>}
        description={`${artifactKindLabel(artifact.kind)} · version ${artifact.version} · ${relTime(artifact.createdAt)}`}
        actions={<Button size="sm" variant="ghost" onClick={() => download(artifact)}><Download className="size-3.5" />Download</Button>}
      />
      <div className="px-5 pb-5"><ArtifactBody artifact={artifact} /></div>
    </Card>
  );
}

function List({ q, empty }: { q: ReturnType<typeof useQuery<Artifact[]>>; empty: string }) {
  if (q.isLoading) return <Skeleton className="h-40 w-full" />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const items = (q.data ?? []).filter((a) => a.kind !== "lesson" && a.kind !== "quiz-result");
  if (!items.length) return <EmptyState compact icon={<FileText className="size-4" />} title="No outputs yet" description={empty} />;
  return <div className="space-y-4">{items.map((a) => <ArtifactCard key={a.id} artifact={a} />)}</div>;
}

/** Everything a single run saved: the report, map, simulation or digest. */
export function RunArtifacts({ runId }: { runId: string }) {
  const q = useQuery({ queryKey: ["artifacts", "run", runId], queryFn: () => api.artifacts.forRun(runId) });
  if (!q.isLoading && !q.isError && !(q.data ?? []).length) return null;
  return <section aria-label="Outputs" className="space-y-3"><h2 className="text-md font-semibold text-fg">Outputs</h2><List q={q} empty="" /></section>;
}

/** The latest outputs across all of a hire's runs. */
export function HireArtifacts({ hireId }: { hireId: string }) {
  const q = useQuery({ queryKey: ["artifacts", "hire", hireId], queryFn: () => api.artifacts.forHire(hireId) });
  return <List q={q} empty="Reports, maps, simulations and plans this agent saves will appear here." />;
}
