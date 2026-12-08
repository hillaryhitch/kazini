"use client";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Brain, CheckCircle2, Cpu, Languages, Send, Star, TriangleAlert, UserPlus, Wrench } from "lucide-react";
import { toast } from "sonner";
import { HarnessTag } from "@/components/kz/harness-tag";
import * as D from "@radix-ui/react-dialog";
import { api } from "@/lib/api";
import { qk, useConnectors, useCredentials, useHarnesses, useHires } from "@/lib/queries";
import { useCan, useMe } from "@/lib/permissions";
import { dateShort, hoursNum, kes, num, pct, relTime } from "@/lib/format";
import type { AgentTemplate } from "@/lib/types";
import { RevealKeyDialog } from "@/components/kz/ide-panel";
import type { NewGatewayKey } from "@/lib/types";
import { Page } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader } from "@/components/ui/card";
import { SheetContent } from "@/components/ui/dialog";
import { Skeleton, Tabs, TabsContent, TabsList, TabsTrigger, Tooltip } from "@/components/ui/misc";
import { ErrorState } from "@/components/ui/states";
import { AgentPortrait, CATEGORY_PALETTES, ConnectorMark } from "@/components/kz/portrait";
import { HireForm } from "@/components/kz/hire-form";
import { MemoryPanel } from "@/components/kz/memory";
import { RequestAgentDialog } from "@/components/kz/hire-requests";

const USD_KES = 129;

function EvalReport({ t }: { t: AgentTemplate }) {
  const r = t.evalReport;
  if (t.kind === "imported" && t.evalScore == null) return (
    <div className="rounded-md border border-border bg-surface-2/50 p-4 text-sm text-fg-muted" data-testid="imported-eval-pending">
      <p className="font-medium text-fg">Evaluation: Pending</p>
      <p className="mt-1">This agent was imported from {t.imported?.host ?? "another platform"} and has not been evaluated yet. It is treated as untrusted: its replies are screened, it gets no access to memory unless granted, and every run goes through budgets, approvals and the trail.</p>
    </div>
  );
  if (!r || t.evalScore == null) return <p className="text-sm text-fg-subtle">No evaluation published for this version.</p>;
  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
        <p className="tnum text-4xl font-semibold tracking-tight text-fg">{t.evalScore}<span className="text-lg font-normal text-fg-subtle">/100</span></p>
        <p className="text-sm text-fg-subtle"><span className="tnum">{num(r.cases ?? 0)}</span> test cases · <span className="tnum">{pct(r.passRate ?? 0)}</span> pass rate{r.evaluatedAt && <> · evaluated {relTime(r.evaluatedAt)}</>}</p>
      </div>
      {r.summary && <p className="mt-2 max-w-[68ch] text-sm text-fg-muted">{r.summary}</p>}
      {r.method && <p className="mt-2 max-w-[68ch] text-sm text-fg-subtle">{r.method.replace(/\.?$/, ".")}{r.suite && <> Test suite <code className="rounded bg-surface-2 px-1 font-mono text-[12px] text-fg-muted">{r.suite}</code></>}</p>}
      {(r.strengths?.length || r.watchouts?.length) ? (
        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          {!!r.strengths?.length && (
            <div className="rounded-lg border border-border bg-surface p-4">
              <p className="text-sm font-medium text-fg">Strengths</p>
              <ul className="mt-2 space-y-1.5">{r.strengths.map((x) => <li key={x} className="flex gap-2 text-sm text-fg-muted"><CheckCircle2 className="mt-1 size-3.5 shrink-0 text-success" />{x}</li>)}</ul>
            </div>
          )}
          {!!r.watchouts?.length && (
            <div className="rounded-lg border border-border bg-surface p-4">
              <p className="text-sm font-medium text-fg">Watch out for</p>
              <ul className="mt-2 space-y-1.5">{r.watchouts.map((x) => <li key={x} className="flex gap-2 text-sm text-fg-muted"><TriangleAlert className="mt-1 size-3.5 shrink-0 text-warning" />{x}</li>)}</ul>
            </div>
          )}
        </div>
      ) : null}
      {!!r.dimensions?.length && <dl className="mt-5 space-y-3.5">
        {r.dimensions.map((d) => (
          <div key={d.key} className="grid grid-cols-[minmax(140px,190px)_1fr_36px] items-center gap-4">
            <dt className="text-sm text-fg-muted">{d.label}</dt>
            <dd className="relative h-2 rounded-full bg-surface-3">
              <span className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${d.score}%` }} />
              {d.benchmark != null && (
                <Tooltip content={`Catalogue benchmark: ${d.benchmark}`}>
                  <span className="absolute -top-1 h-4 w-0.5 rounded-full bg-fg" style={{ left: `${d.benchmark}%` }} aria-label={`Benchmark ${d.benchmark}`} />
                </Tooltip>
              )}
            </dd>
            <dd className="tnum text-right text-sm font-medium text-fg">{d.score}</dd>
          </div>
        ))}
      </dl>}
      {r.dimensions?.some((d) => d.benchmark != null) && <p className="mt-3 flex items-center gap-2 text-xs text-fg-subtle"><span className="h-3 w-0.5 rounded-full bg-fg" aria-hidden />Catalogue benchmark for each dimension</p>}
    </div>
  );
}

function Estimator({ t, markupPct }: { t: AgentTemplate; markupPct: number }) {
  const [hoursPerWeek, setHours] = useState(6);
  const [weeks, setWeeks] = useState(4);
  const rate = t.hourlyRateKes * (1 + markupPct / 100);
  const totalHours = hoursPerWeek * weeks;
  const total = totalHours * rate;
  const tph = t.evalReport?.tokensPerHour ?? { input: 600_000, output: 60_000 };
  const tokenKesPerHour = ((tph.input * 2 + tph.output * 10) / 1e6) * USD_KES;
  const tokenShare = Math.min(1, tokenKesPerHour / rate);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3">
        <label className="text-sm text-fg-muted">Hours a week
          <input type="number" min={1} max={60} value={hoursPerWeek} onChange={(e) => setHours(Math.max(1, Math.min(60, Number(e.target.value) || 1)))} className="tnum mt-1 h-8 w-full rounded-md border border-border bg-surface px-2.5 text-sm text-fg shadow-xs focus:border-accent focus:outline-none focus:ring-3 focus:ring-[var(--ring)]/40" />
        </label>
        <label className="text-sm text-fg-muted">Weeks
          <input type="number" min={1} max={52} value={weeks} onChange={(e) => setWeeks(Math.max(1, Math.min(52, Number(e.target.value) || 1)))} className="tnum mt-1 h-8 w-full rounded-md border border-border bg-surface px-2.5 text-sm text-fg shadow-xs focus:border-accent focus:outline-none focus:ring-3 focus:ring-[var(--ring)]/40" />
        </label>
      </div>
      <div className="flex items-baseline justify-between border-t border-border pt-3">
        <span className="text-sm text-fg-subtle">{totalHours} hours</span>
        <span className="tnum text-xl font-semibold text-fg">{kes(total)}</span>
      </div>
      <div>
        <p className="mb-1.5 text-xs text-fg-subtle">What one hour pays for</p>
        <div className="flex h-2 overflow-hidden rounded-full" aria-hidden>
          <span className="h-full bg-accent" style={{ width: `${tokenShare * 100}%` }} />
          <span className="h-full flex-1 bg-surface-3" />
        </div>
        <dl className="mt-2 space-y-1 text-xs">
          <div className="flex justify-between"><dt className="flex items-center gap-1.5 text-fg-muted"><span className="size-2 rounded-full bg-accent" />Model tokens (~{num(Math.round((tph.input + tph.output) / 1000))}k)</dt><dd className="tnum text-fg">{kes(tokenKesPerHour)}</dd></div>
          <div className="flex justify-between"><dt className="flex items-center gap-1.5 text-fg-muted"><span className="size-2 rounded-full bg-surface-3 ring-1 ring-border-strong" />Hosting, evals and support</dt><dd className="tnum text-fg">{kes(rate - tokenKesPerHour)}</dd></div>
        </dl>
        <p className="mt-2 text-xs text-fg-subtle">You pay for active work only. Time waiting for your approval is never billed.{markupPct ? ` Includes your ${markupPct}% service markup.` : ""}</p>
      </div>
    </div>
  );
}

function AlreadyOnTeam({ hires }: { hires: Array<{ id: string; displayName: string }> }) {
  return <p className="mt-2 text-xs text-fg-subtle">Already on your team: {hires.slice(0, 3).map((h, i) => <span key={h.id}>{i > 0 && ", "}<Link href={`/team/${h.id}`} className="text-accent-text hover:underline">{h.displayName}</Link></span>)}{hires.length > 3 && <> and <Link href="/team" className="text-accent-text hover:underline">{hires.length - 3} more</Link></>}</p>;
}

export default function AgentCvPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const me = useMe();
  const qc = useQueryClient();
  const canHire = useCan("hires.create");
  const canRequest = useCan("hires.request") && !canHire;
  const money = useCan("benefits.view");
  const canAuto = useCan("org.manage");
  const [hiring, setHiring] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const tpl = useQuery({ queryKey: qk.agent(id), queryFn: () => api.catalog.agent(id) });
  const connectors = useConnectors();
  const credentials = useCredentials();
  const harnesses = useHarnesses();
  const hires = useHires();
  const myHires = useMemo(() => (hires.data ?? []).filter((h) => h.templateId === id && h.status !== "released"), [hires.data, id]);
  const [revealed, setRevealed] = useState<{ hireId: string; key: NewGatewayKey } | null>(null);
  const hire = useMutation({
    mutationFn: api.hires.create,
    onSuccess: (h) => { qc.invalidateQueries({ queryKey: qk.hires }); if (h.gatewayKey) { setRevealed({ hireId: h.id, key: h.gatewayKey }); setHiring(false); return; } toast.success(`${h.displayName} joined your team`, { description: `Budget ${kes(h.budgetCapKes)}. Assign a first task from their page.` }); router.push(`/team/${h.id}`); },
    onError: (e: Error) => toast.error(e.message),
  });

  if (tpl.error) return <Page><ErrorState error={tpl.error} onRetry={() => tpl.refetch()} /></Page>;
  const t = tpl.data;
  if (!t) return <Page><Skeleton className="h-24 w-full rounded-lg" /><div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]"><Skeleton className="h-96 rounded-lg" /><Skeleton className="h-80 rounded-lg" /></div></Page>;
  const r = t.evalReport;
  const pal = CATEGORY_PALETTES[t.category];

  return (
    <Page>
      <RevealKeyDialog fresh={revealed?.key ?? null} onClose={() => { const id2 = revealed?.hireId; setRevealed(null); if (id2) router.push(`/team/${id2}`); }} />
      <Link href="/hire" className="mb-5 inline-flex items-center gap-1.5 text-sm text-fg-subtle hover:text-fg"><ArrowLeft className="size-3.5" />Talent catalogue</Link>
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0">
          <header className="flex flex-col gap-5 sm:flex-row sm:items-center">
            <AgentPortrait seed={t.id} category={t.category} size={80} name={t.name} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="display text-3xl text-fg">{t.name}</h1>
                <Badge tone="outline"><span className="size-1.5 rounded-full" style={{ background: pal.c[0] }} />{pal.label}</Badge>
                <HarnessTag harness={t.harness} />
              </div>
              <p className="mt-1 text-md text-fg-muted">{t.title}</p>
              <p className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-fg-subtle">
                {r?.stats && <span className="tnum flex items-center gap-1"><Star className="size-3.5 fill-current text-warning" />{r.stats.avgRating.toFixed(1)} from {num(r.stats.jobsCompleted)} jobs</span>}
                {r?.stats && <span className="tnum">{num(r.stats.hoursWorked)} hours worked</span>}
                {r?.stats && <span className="tnum">{pct(r.stats.repeatHireRate)} rehired</span>}
                {t.hiresInOrg ? <span className="tnum">{t.hiresInOrg} {t.hiresInOrg === 1 ? "hire" : "hires"} in {me.org.name}</span> : null}
                <span className="flex items-center gap-1"><Cpu className="size-3.5" />{t.model} · v{t.version}</span>
                {r?.languages && <span className="flex items-center gap-1"><Languages className="size-3.5" />{r.languages.join(", ")}</span>}
              </p>
            </div>
          </header>

          <Tabs defaultValue="cv" className="mt-8">
            <TabsList>
              <TabsTrigger value="cv">CV</TabsTrigger>
              <TabsTrigger value="tools"><Wrench />Tools</TabsTrigger>
              <TabsTrigger value="memory"><Brain />What this agent remembers</TabsTrigger>
            </TabsList>
            <TabsContent value="cv" className="space-y-10 pt-6">
              <section>
                <h2 className="text-md font-semibold text-fg">Summary</h2>
                <p className="mt-2 max-w-[68ch] text-base leading-7 text-fg-muted">{t.summary}</p>
                <ul className="mt-4 flex flex-wrap gap-1.5" aria-label="Skills">
                  {t.skills.map((s) => <li key={s} className="rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg-muted">{s}</li>)}
                </ul>
              </section>
              <section>
                <h2 className="mb-4 text-md font-semibold text-fg">Evaluation report</h2>
                <EvalReport t={t} />
              </section>
              {!!r?.trackRecord?.length && <section>
                <h2 className="text-md font-semibold text-fg">Track record</h2>
                <p className="text-sm text-fg-subtle">Recent engagements with ratings from the people who assigned them.</p>
                <ol className="mt-4 space-y-0">
                  {(r?.trackRecord ?? []).map((j, i, arr) => (
                    <li key={j.title} className="relative grid grid-cols-[16px_1fr] gap-4">
                      <span className="relative flex justify-center"><span className="mt-1.5 size-2 rounded-full border-2 border-accent bg-surface" />{i < arr.length - 1 && <span className="absolute top-4 bottom-0 w-px bg-border" />}</span>
                      <div className="pb-6">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <p className="text-sm font-medium text-fg">{j.title}</p>
                          <p className="tnum text-xs text-fg-subtle">{dateShort(j.completedAt)} · {hoursNum(j.hours)} h · <Star className="inline size-3 -translate-y-px fill-current text-warning" /> {j.rating.toFixed(1)}</p>
                        </div>
                        <p className="text-sm text-fg-subtle">{j.client}</p>
                        <p className="mt-1 flex items-center gap-1.5 text-sm text-fg-muted"><CheckCircle2 className="size-3.5 text-success" />{j.outcome}</p>
                      </div>
                    </li>
                  ))}
                </ol>
              </section>}
            </TabsContent>
            <TabsContent value="tools" className="pt-6">
              <p className="mb-4 max-w-[68ch] text-sm text-fg-subtle">Default tools for this role. When you hire, you choose which ones to grant and which credentials they use. High-risk actions wait for a person unless an admin allows otherwise.</p>
              <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
                {t.defaultTools.map((g) => {
                  const c = connectors.data?.find((x) => x.key === g.connector);
                  const a = c?.actions.find((x) => x.key === g.action);
                  return (
                    <li key={g.connector + g.action} className="flex items-center gap-3 px-4 py-3">
                      <ConnectorMark name={c?.name ?? g.connector} category={c?.category ?? ""} icon={c?.icon} iconType={c?.iconType} />
                      <div className="min-w-0 flex-1"><p className="text-sm font-medium text-fg">{a?.name ?? g.action} <span className="font-normal text-fg-subtle">in {c?.name ?? g.connector}</span></p><p className="truncate text-xs text-fg-subtle">{a?.description}</p></div>
                      {a?.risk === "high" ? <Badge tone="warning">High risk</Badge> : <Badge tone="outline">Read</Badge>}
                    </li>
                  );
                })}
              </ul>
            </TabsContent>
            <TabsContent value="memory" className="pt-6">
              <MemoryPanel query={{ scope: "hire" }} scopeIds={myHires.map((h) => h.id)}
                description={myHires.length ? `Experience your ${myHires.length === 1 ? "hire" : "hires"} of this role (${myHires.map((h) => h.displayName).join(", ")}) built up in ${me.org.name}. A new hire starts fresh but can use organisation memory.` : "You haven't hired this role yet. Each hire builds its own memory of your organisation from its first task."}
                empty="Memories appear after a hire finishes its first task." />
            </TabsContent>
          </Tabs>
        </div>

        <aside className="lg:sticky lg:top-[76px] lg:self-start">
          <Card>
            {money ? (
              <div className="border-b border-border p-4">
                <p className="tnum text-2xl font-semibold tracking-tight text-fg">{kes(t.hourlyRateKes * (1 + me.org.markupPct / 100))}<span className="text-base font-normal text-fg-subtle"> / hour</span></p>
                <p className="mt-0.5 text-sm text-fg-subtle">Billed per hour of active work</p>
                <Button variant="primary" size="lg" className="mt-4 w-full" disabled={!canHire} onClick={() => setHiring(true)}><UserPlus />Hire {t.name}</Button>
                {myHires.length > 0 && <AlreadyOnTeam hires={myHires} />}
              </div>
            ) : (
              <div className="p-4">
                <p className="text-md font-semibold text-fg">Need {t.name} on your team?</p>
                <p className="mt-1 text-sm text-fg-subtle">{canRequest ? "Hiring is done by admins. Send a request with what the agent will do and how many hours a month you need." : "Your role can browse the catalogue. Ask an admin to hire an agent for your team."}</p>
                {canRequest && <Button variant="primary" size="lg" className="mt-4 w-full" onClick={() => setRequesting(true)}><Send />Request this agent</Button>}
                {canRequest && <Link href="/requests" className="mt-2 block text-center text-xs text-fg-subtle hover:text-fg">See my requests</Link>}
                {myHires.length > 0 && <AlreadyOnTeam hires={myHires} />}
              </div>
            )}
            {money && <><CardHeader title="Estimate the cost" className="pb-2" />
            <div className="px-4 pb-4"><Estimator t={t} markupPct={me.org.markupPct} /></div></>}
          </Card>
        </aside>
      </div>

      {canRequest && <RequestAgentDialog open={requesting} onOpenChange={setRequesting} target={{ templateId: t.id, name: t.name, title: t.title }} />}
      <D.Root open={hiring} onOpenChange={setHiring}>
        <SheetContent title={`Hire ${t.name}`} description={`${kes(t.hourlyRateKes)} an hour · ${t.title}`} width={560}
          footer={<><Button onClick={() => setHiring(false)}>Cancel</Button><Button variant="primary" type="submit" form="hire-form" loading={hire.isPending}>Hire {t.name}</Button></>}>
          <HireForm template={t} strongModels={harnesses.data?.strongModels ?? []} handsfreeEnabled={harnesses.data?.items.find((h) => h.id === "handsfree")?.enabled ?? true} connectors={connectors.data ?? []} credentials={credentials.data ?? []} canAutoApprove={canAuto} onSubmit={(input) => hire.mutateAsync(input).then(() => undefined, () => undefined)} />
        </SheetContent>
      </D.Root>
    </Page>
  );
}
