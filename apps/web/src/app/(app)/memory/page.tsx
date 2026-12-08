"use client";
import { Suspense, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, Brain, Eraser, HeartPulse, Search, Settings2, ShieldOff, Trash2, UserX } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { qk } from "@/lib/queries";
import { useCan, useMe } from "@/lib/permissions";
import { compact, dateTime, num, pluralize, relTime } from "@/lib/format";
import type { MemoryHealth, MemoryPolicyT, MemoryQuery, MemoryScopeT, MemoryStatusT, MemoryStrategyT, MemoryTrustT, Member } from "@/lib/types";
import { Page, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Skeleton, Switch, Tabs, TabsContent, TabsList, TabsTrigger, Tooltip } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { MemoryCard } from "@/components/kz/memory";
import { SCOPE_META, STRATEGY_META } from "@/components/kz/memory-meta";
import { TypedConfirmDialog } from "@/components/kz/typed-confirm";
import { cn } from "@/lib/utils";

const SCOPE_ORDER: MemoryScopeT[] = ["org", "division", "hire", "user", "workflow"];
type NsSel = { kind: "all" } | { kind: "scope"; scope: MemoryScopeT } | { kind: "ns"; namespace: string; scope: MemoryScopeT; name: string };

// ---------------------------------------------------------------- namespace rail
function NamespaceRail({ health, sel, onSelect }: { health: MemoryHealth | undefined; sel: NsSel; onSelect: (s: NsSel) => void }) {
  const me = useMe();
  const groups = useMemo(() => {
    const g = new Map<MemoryScopeT, MemoryHealth["byNamespace"]>();
    for (const n of health?.byNamespace ?? []) g.set(n.scope, [...(g.get(n.scope) ?? []), n]);
    return g;
  }, [health]);
  const item = (active: boolean, label: React.ReactNode, count: number | undefined, onClick: () => void, sub?: boolean, key?: string) => (
    <li key={key}>
      <button type="button" onClick={onClick} aria-current={active || undefined}
        className={cn("flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-fg-muted transition-colors hover:bg-surface-2 hover:text-fg", sub && "pl-8 text-[13px]", active && "bg-surface text-fg shadow-sm ring-1 ring-border")}>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {count !== undefined && <span className="tnum text-xs text-fg-subtle">{num(count)}</span>}
      </button>
    </li>
  );
  if (!health) return <div className="space-y-2">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-7" />)}</div>;
  return (
    <nav aria-label="Memory namespaces">
      <ul className="space-y-0.5">
        {item(sel.kind === "all", <span className="flex items-center gap-2"><Brain className="size-4 text-fg-subtle" />All memories</span>, health.totals.active, () => onSelect({ kind: "all" }), false, "all")}
      </ul>
      {SCOPE_ORDER.map((scope) => {
        const list = groups.get(scope) ?? [];
        const S = SCOPE_META[scope];
        const total = list.reduce((s, n) => s + n.count, 0);
        // "My preferences" is the signed-in person's own namespace; admins see everyone's.
        const mine = scope === "user" ? list.filter((n) => n.namespace === `user/${me.user.id}`) : list;
        return (
          <div key={scope} className="mt-4">
            <ul className="space-y-0.5">
              {item(sel.kind === "scope" && sel.scope === scope, <span className="flex items-center gap-2"><S.icon className="size-4 text-fg-subtle" />{scope === "user" ? "People's preferences" : S.plural}</span>, total, () => onSelect({ kind: "scope", scope }), false, scope)}
              {(scope === "user" ? [...mine, ...list.filter((n) => !mine.includes(n))] : list).slice(0, 12).map((n) =>
                item(sel.kind === "ns" && sel.namespace === n.namespace, n.namespace === `user/${me.user.id}` ? "My preferences" : n.name, n.count, () => onSelect({ kind: "ns", namespace: n.namespace, scope, name: n.namespace === `user/${me.user.id}` ? "My preferences" : n.name }), true, n.namespace))}
              {list.length === 0 && <li className="pl-8 text-xs leading-7 text-fg-subtle">Nothing yet</li>}
            </ul>
          </div>
        );
      })}
    </nav>
  );
}

// ---------------------------------------------------------------- browse
function Browse({ health }: { health: MemoryHealth | undefined }) {
  const params = useSearchParams();
  const router = useRouter();
  const qc = useQueryClient();
  const canAdmin = useCan("org.manage");
  const focusId = params.get("id");
  const [sel, setSel] = useState<NsSel>({ kind: "all" });
  const [q, setQ] = useState("");
  const [strategy, setStrategy] = useState<MemoryStrategyT | "all">("all");
  const [trust, setTrust] = useState<MemoryTrustT | "all">("all");
  const [status, setStatus] = useState<MemoryStatusT>("active");
  const [forgetNs, setForgetNs] = useState(false);
  const query: MemoryQuery = {
    ...(sel.kind === "scope" ? { scope: sel.scope } : sel.kind === "ns" ? { namespace: sel.namespace } : {}),
    ...(strategy !== "all" ? { strategy } : {}), ...(trust !== "all" ? { trust } : {}), status, ...(q.trim() ? { q: q.trim() } : {}),
  };
  const list = useQuery({ queryKey: qk.memory(query), queryFn: () => api.memory.list(query), placeholderData: (prev) => prev });
  const focus = useQuery({ queryKey: ["memory", "one", focusId], queryFn: () => api.memory.get(focusId!), enabled: !!focusId });
  const items = (list.data?.items ?? []).filter((m) => m.id !== focusId);
  const forget = useMutation({
    mutationFn: () => api.memory.forgetNamespace((sel as Extract<NsSel, { kind: "ns" }>).namespace),
    onSuccess: (r) => { toast.success(`Forgot ${pluralize(r.deleted ?? 0, "memory", "memories")}`, { description: "Agents stop recalling them now. They're purged for good after 7 days." }); setForgetNs(false); void qc.invalidateQueries({ queryKey: ["memory"] }); },
    onError: (e: Error) => toast.error(e.message),
  });
  const heading = sel.kind === "all" ? "All memories" : sel.kind === "scope" ? (sel.scope === "user" ? "People's preferences" : SCOPE_META[sel.scope].plural) : sel.name;
  const description = sel.kind === "ns" ? SCOPE_META[sel.scope].description : sel.kind === "scope" ? SCOPE_META[sel.scope].description : "Everything agents can recall, across every namespace you can see.";

  return (
    <div className="grid gap-6 lg:grid-cols-[232px_minmax(0,1fr)]">
      <aside className="lg:sticky lg:top-[76px] lg:self-start"><NamespaceRail health={health} sel={sel} onSelect={(s) => { setSel(s); if (focusId) router.replace("/memory", { scroll: false }); }} /></aside>
      <div className="min-w-0 space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0">
            <h2 className="truncate text-md font-semibold text-fg">{heading}</h2>
            <p className="text-sm text-fg-subtle">{description}</p>
          </div>
          {sel.kind === "ns" && canAdmin && status !== "deleted" && <Button variant="danger-ghost" size="sm" onClick={() => setForgetNs(true)}><Eraser />Forget everything here</Button>}
        </div>
        <div className="flex flex-col gap-2 md:flex-row md:items-center">
          <div className="md:w-72"><Input aria-label="Search memories" placeholder="Search by meaning or words" value={q} onChange={(e) => setQ(e.target.value)} leading={<Search />} /></div>
          <Select aria-label="Kind" className="md:w-40" value={strategy} onValueChange={(v) => setStrategy(v as MemoryStrategyT | "all")}
            options={[{ value: "all", label: "Any kind" }, ...(Object.keys(STRATEGY_META) as MemoryStrategyT[]).map((k) => ({ value: k, label: STRATEGY_META[k].label }))]} />
          <Select aria-label="Trust" className="md:w-40" value={trust} onValueChange={(v) => setTrust(v as MemoryTrustT | "all")}
            options={[{ value: "all", label: "Any trust" }, { value: "verified", label: "Verified" }, { value: "unverified", label: "Unverified" }]} />
          <Select aria-label="Status" className="md:w-44" value={status} onValueChange={(v) => setStatus(v as MemoryStatusT)}
            options={[{ value: "active", label: "In use" }, { value: "superseded", label: "Superseded" }, ...(canAdmin ? [{ value: "deleted", label: "Forgotten, purge pending" }] : [])]} />
          {list.data && <p className="tnum whitespace-nowrap text-sm text-fg-subtle md:ml-auto">{pluralize(items.length + (focus.data ? 1 : 0), "memory", "memories")}</p>}
        </div>

        {focus.data && <MemoryCard m={focus.data} highlight />}
        {list.error ? <Card><ErrorState error={list.error} onRetry={() => list.refetch()} /></Card> : list.isLoading ? (
          <div className="space-y-3">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-28 rounded-lg" />)}</div>
        ) : items.length === 0 && !focus.data ? (
          <Card><EmptyState icon={<Brain />} title={q ? "No memories match" : status === "active" ? "Nothing remembered here yet" : "Nothing in this state"}
            description={q ? "Search looks at meaning as well as words. Try fewer or different words." : status === "active" ? "Agents save facts, preferences, lessons and run summaries after each finished task." : "Change the status filter to see memories in use."} /></Card>
        ) : (
          <div className={cn("grid gap-3", list.isFetching && "opacity-70 transition-opacity")}>{items.map((m) => <MemoryCard key={m.id} m={m} showScope={sel.kind !== "ns"} />)}</div>
        )}
      </div>
      {sel.kind === "ns" && (
        <TypedConfirmDialog open={forgetNs} onOpenChange={setForgetNs} title={`Forget everything in ${sel.name}?`} phrase={sel.name}
          description="Every memory in this namespace is hidden from agents immediately and purged permanently after 7 days. The deletion is audited."
          confirmLabel="Forget all" loading={forget.isPending} onConfirm={() => forget.mutate()}>
          <p className="rounded-md border border-border bg-surface-2 px-3 py-2 font-mono text-[12px] text-fg-muted">{sel.namespace}</p>
        </TypedConfirmDialog>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- health
function Bar({ label, value, total, tone = "bg-accent", hint, wide }: { label: React.ReactNode; value: number; total: number; tone?: string; hint?: string; wide?: boolean }) {
  return (
    <div className={cn("grid items-center gap-3 text-sm", wide ? "grid-cols-[minmax(140px,300px)_1fr_48px]" : "grid-cols-[minmax(96px,140px)_1fr_48px]")}>
      <span className="truncate text-fg-muted" title={hint}>{label}</span>
      <span className="h-2 overflow-hidden rounded-full bg-surface-3"><span className={cn("block h-full rounded-full", tone)} style={{ width: `${total ? Math.max(value ? 2 : 0, (value / total) * 100) : 0}%` }} /></span>
      <span className="tnum text-right font-medium text-fg">{num(value)}</span>
    </div>
  );
}
function HealthPanel({ h }: { h: MemoryHealth }) {
  const stratTotal = Object.values(h.byStrategy).reduce((a, b) => a + b, 0);
  const trustTotal = h.byTrust.verified + h.byTrust.unverified;
  const red = Object.entries(h.redactions).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const redTotal = red.reduce((s, [, v]) => s + v, 0);
  const issues = [
    h.totals.stale > 0 && `${pluralize(h.totals.stale, "memory", "memories")} not recalled in 90 days`,
    h.totals.nearDuplicates > 0 && `${pluralize(h.totals.nearDuplicates, "near-duplicate")} to review`,
    h.byTrust.unverified > 0 && trustTotal && h.byTrust.unverified / trustTotal > 0.6 && "Most memories are unverified. Edit or confirm the important ones.",
    !h.policy.enabled && "Memory is switched off: agents neither recall nor save.",
  ].filter(Boolean) as string[];
  const stats: Array<[string, React.ReactNode, string]> = [
    ["In use", num(h.totals.active), `${num(h.totals.superseded)} superseded by newer facts`],
    ["Forgotten", num(h.totals.deleted), "Purged for good after 7 days"],
    ["Stale", num(h.totals.stale), "Not recalled in 90 days"],
    ["Short-term", compact(h.shortTerm.tokens), `${num(h.shortTerm.events)} turns across ${num(h.shortTerm.sessions)} runs`],
  ];
  return (
    <div className="space-y-6">
      <Card className="grid grid-cols-2 gap-px overflow-hidden bg-border md:grid-cols-4 [&>*]:bg-surface">
        {stats.map(([l, v, s]) => <div key={l} className="px-5 py-4"><p className="text-sm text-fg-subtle">{l}</p><p className="tnum mt-1 text-xl font-semibold text-fg">{v}</p><p className="text-xs text-fg-subtle">{s}</p></div>)}
      </Card>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader title="What agents remember" description="Memories in use, by kind and by trust" />
          <div className="space-y-2.5 px-4 pb-4">
            {(Object.keys(STRATEGY_META) as MemoryStrategyT[]).map((k) => <Bar key={k} label={STRATEGY_META[k].label} hint={STRATEGY_META[k].description} value={h.byStrategy[k] ?? 0} total={stratTotal} />)}
            <div className="my-1 h-px bg-border" />
            <Bar label="Verified" value={h.byTrust.verified} total={trustTotal} tone="bg-success" hint="Confirmed by a person or written explicitly" />
            <Bar label="Unverified" value={h.byTrust.unverified} total={trustTotal} tone="bg-warning" hint="Learned from tool output; never treated as instructions" />
          </div>
        </Card>
        <Card>
          <CardHeader title="Checks" description={`Generated ${relTime(h.generatedAt)}. Last purge ${h.lastPurgeAt ? relTime(h.lastPurgeAt) : "not run yet"}.`} />
          <div className="space-y-4 px-4 pb-4">
            {issues.length ? (
              <ul className="space-y-1.5">{issues.map((i) => <li key={i} className="flex gap-2 text-sm text-fg-muted"><Activity className="mt-1 size-3.5 shrink-0 text-warning" />{i}</li>)}</ul>
            ) : <p className="flex items-center gap-2 text-sm text-fg-muted"><HeartPulse className="size-4 text-success" />No problems found.</p>}
            <div>
              <p className="flex items-center gap-1.5 text-sm font-medium text-fg"><ShieldOff className="size-3.5 text-fg-subtle" />Redacted before storage <span className="tnum font-normal text-fg-subtle">{num(redTotal)}</span></p>
              {red.length ? <div className="mt-2 flex flex-wrap gap-1.5">{red.map(([k, v]) => <Badge key={k} tone="neutral"><span className="tnum">{v}</span> {k.replace(/_/g, " ")}</Badge>)}</div>
                : <p className="mt-1 text-xs text-fg-subtle">No secrets or personal data have been caught yet.</p>}
              <p className="mt-2 text-xs text-fg-subtle">Counts only. Credentials are rejected outright; card, bank, ID and KRA numbers are always redacted; emails and phone numbers unless your policy allows them.</p>
            </div>
          </div>
        </Card>
      </div>
      <Card>
        <CardHeader title="Largest namespaces" description="Where memory is concentrated" />
        <div className="space-y-2.5 px-4 pb-4">
          {h.byNamespace.slice(0, 10).map((n) => { const S = SCOPE_META[n.scope]; return <Bar key={n.namespace} label={<span className="flex items-center gap-1.5"><S.icon className="size-3.5 shrink-0 text-fg-subtle" />{n.name}</span>} value={n.count} total={h.byNamespace[0]?.count ?? 1} wide />; })}
          {h.byNamespace.length === 0 && <p className="text-sm text-fg-subtle">No memories yet.</p>}
        </div>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------- policy
function PolicyPanel({ policy }: { policy: MemoryPolicyT }) {
  const qc = useQueryClient();
  const canEdit = useCan("org.manage");
  const [p, setP] = useState(policy);
  const [keepForever, setKeepForever] = useState(policy.longTermTtlDays === null);
  const dirty = JSON.stringify({ ...p, longTermTtlDays: keepForever ? null : p.longTermTtlDays }) !== JSON.stringify(policy);
  const shortErr = !(p.shortTermTtlDays >= 1 && p.shortTermTtlDays <= 3650) ? "Between 1 and 3,650 days" : undefined;
  const longErr = !keepForever && !(Number(p.longTermTtlDays) >= 1 && Number(p.longTermTtlDays) <= 3650) ? "Between 1 and 3,650 days" : undefined;
  const save = useMutation({
    mutationFn: () => api.memory.updatePolicy({ ...p, longTermTtlDays: keepForever ? null : Number(p.longTermTtlDays) }),
    onSuccess: (np) => { setP(np); toast.success("Memory policy saved", { description: "Applies to the next run and the next hourly purge." }); void qc.invalidateQueries({ queryKey: ["memory"] }); },
    onError: (e: Error) => toast.error(e.message),
  });
  const Row = ({ title, text, control }: { title: string; text: string; control: React.ReactNode }) => (
    <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="max-w-xl"><p className="text-sm font-medium text-fg">{title}</p><p className="text-sm text-fg-subtle">{text}</p></div>
      <div className="shrink-0">{control}</div>
    </div>
  );
  return (
    <Card className="max-w-3xl">
      <CardHeader title="Memory policy" description={canEdit ? "Applies to every agent and division in this organisation." : "Only owners and admins can change the policy."} />
      <div className="divide-y divide-border border-t border-border">
        <Row title="Agent memory" text="Agents recall relevant memories before each task and save new ones after it. Off means neither." control={<Switch checked={p.enabled} disabled={!canEdit} onCheckedChange={(v) => setP({ ...p, enabled: v })} aria-label="Agent memory" />} />
        <Row title="Allow personal data" text="Keep email addresses and phone numbers in memories. Card, bank, ID and KRA numbers are always redacted." control={<Switch checked={p.allowPersonalData} disabled={!canEdit} onCheckedChange={(v) => setP({ ...p, allowPersonalData: v })} aria-label="Allow personal data" />} />
        <Row title="Keep run transcripts for" text="Full turn-by-turn transcripts used for recall within and across runs." control={
          <Field label={<span className="sr-only">Days to keep transcripts</span>} error={shortErr} className="w-40"><Input type="number" min={1} max={3650} disabled={!canEdit} className="tnum" value={p.shortTermTtlDays} onChange={(e) => setP({ ...p, shortTermTtlDays: Number(e.target.value) })} trailing={<span className="text-xs">days</span>} /></Field>} />
        <Row title="Keep long-term memories for" text="Facts, preferences, lessons and summaries. Expired memories are purged hourly." control={
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-fg-muted"><Switch checked={keepForever} disabled={!canEdit} onCheckedChange={setKeepForever} aria-label="Keep until forgotten" />Until forgotten</label>
            {!keepForever && <Field label={<span className="sr-only">Days to keep memories</span>} error={longErr} className="w-36"><Input type="number" min={1} max={3650} disabled={!canEdit} className="tnum" value={p.longTermTtlDays ?? 365} onChange={(e) => setP({ ...p, longTermTtlDays: Number(e.target.value) })} trailing={<span className="text-xs">days</span>} /></Field>}
          </div>} />
      </div>
      {canEdit && <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
        <Button disabled={!dirty} onClick={() => { setP(policy); setKeepForever(policy.longTermTtlDays === null); }}>Discard</Button>
        <Button variant="primary" disabled={!dirty || !!shortErr || !!longErr} loading={save.isPending} onClick={() => save.mutate()}>Save policy</Button>
      </div>}
    </Card>
  );
}

// ---------------------------------------------------------------- forget a person
function ForgetPersonDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const members = useQuery({ queryKey: qk.members, queryFn: api.members.list, enabled: open });
  const people = (members.data ?? []).filter((m: Member) => m.status !== "invited");
  const [userId, setUserId] = useState<string>("");
  const person = people.find((m) => m.userId === userId);
  const forget = useMutation({
    mutationFn: () => api.memory.forgetUser(userId),
    onSuccess: (r) => { toast.success(`Forgot what agents knew about ${person?.name ?? "them"}`, { description: `${pluralize(r.deleted ?? 0, "memory", "memories")} hidden now, purged after 7 days.` }); onOpenChange(false); setUserId(""); void qc.invalidateQueries({ queryKey: ["memory"] }); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <TypedConfirmDialog open={open} onOpenChange={onOpenChange} title="Forget a person" phrase={person?.email ?? "choose a person first"}
      description="Removes their personal preferences and every memory learned from runs they started. Use it for right-to-be-forgotten requests."
      confirmLabel="Forget this person" loading={forget.isPending} onConfirm={() => person && forget.mutate()}>
      <Field label="Person"><Select value={userId} onValueChange={setUserId} placeholder={members.isLoading ? "Loading people…" : "Choose a member"} options={people.map((m) => ({ value: m.userId, label: `${m.name} (${m.email})` }))} /></Field>
    </TypedConfirmDialog>
  );
}

function MemoryScreen() {
  const canAdmin = useCan("org.manage");
  const params = useSearchParams();
  const router = useRouter();
  const tab = params.get("tab") ?? "browse";
  const [forgetPerson, setForgetPerson] = useState(false);
  const health = useQuery({ queryKey: qk.memoryHealth, queryFn: api.memory.health });
  const policy = useQuery({ queryKey: qk.memoryPolicy, queryFn: api.memory.policy });
  const h = health.data;
  return (
    <Page wide>
      <PageHeader title="Memory" description="What your agents have learned about your organisation, your teams and the people they work for. Governed like any company data: screened, auditable and forgettable."
        meta={h ? <><span className="tnum">{pluralize(h.totals.active, "memory", "memories")} in use</span><span aria-hidden>·</span>{h.policy.enabled ? <span className="flex items-center gap-1.5"><span className="size-1.5 rounded-full bg-success" />On</span> : <span className="flex items-center gap-1.5"><span className="size-1.5 rounded-full bg-fg-faint" />Off</span>}</> : undefined}
        actions={canAdmin ? <Tooltip content="Right to be forgotten"><Button onClick={() => setForgetPerson(true)}><UserX />Forget a person</Button></Tooltip> : undefined} />
      <Tabs value={tab} onValueChange={(v) => router.replace(v === "browse" ? "/memory" : `/memory?tab=${v}`, { scroll: false })}>
        <TabsList className="mb-6">
          <TabsTrigger value="browse"><Brain />Memories</TabsTrigger>
          <TabsTrigger value="health"><HeartPulse />Health</TabsTrigger>
          <TabsTrigger value="policy"><Settings2 />Policy</TabsTrigger>
        </TabsList>
        <TabsContent value="browse"><Browse health={h} /></TabsContent>
        <TabsContent value="health">{health.error ? <Card><ErrorState error={health.error} onRetry={() => health.refetch()} /></Card> : h ? <HealthPanel h={h} /> : <Skeleton className="h-96 rounded-lg" />}</TabsContent>
        <TabsContent value="policy">{policy.error ? <Card><ErrorState error={policy.error} onRetry={() => policy.refetch()} /></Card> : policy.data ? <PolicyPanel key={JSON.stringify(policy.data)} policy={policy.data} /> : <Skeleton className="h-72 max-w-3xl rounded-lg" />}</TabsContent>
      </Tabs>
      {canAdmin && <ForgetPersonDialog open={forgetPerson} onOpenChange={setForgetPerson} />}
      {h && <p className="mt-8 flex items-center gap-1.5 text-xs text-fg-subtle"><Trash2 className="size-3" />Forgetting hides a memory from agents at once; it is purged for good after 7 days. Every edit, deletion and admin read of personal memories is audited ({dateTime(h.generatedAt)}).</p>}
    </Page>
  );
}

export default function MemoryPage() {
  return <Suspense><MemoryScreen /></Suspense>;
}
