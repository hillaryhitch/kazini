"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Brain, FileText, GraduationCap, KeyRound, CirclePause, CirclePlay, ListChecks, MoreHorizontal, Send, Settings2, UserMinus, Activity, Wrench, Footprints } from "lucide-react";
import { toast } from "sonner";
import * as D from "@radix-ui/react-dialog";
import { api } from "@/lib/api";
import { qk, LIVE_MS, useConnectors, useCredentials, useHarnesses } from "@/lib/queries";
import { HarnessTag } from "@/components/kz/harness-tag";
import { HarnessSelect } from "@/components/kz/harness-select";
import { useCan } from "@/lib/permissions";
import { hours, hoursNum, kes, relTime, dateShort } from "@/lib/format";
import { BudgetHours } from "@/components/kz/usage";
import { useRunStream } from "@/lib/use-run-stream";
import type { HireDetail, Task } from "@/lib/types";
import { Page } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader } from "@/components/ui/card";
import { Dialog, DialogContent, SheetContent } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/dropdown";
import { Checkbox, Skeleton, Switch, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/misc";
import { Select } from "@/components/ui/select";
import { EmptyState, ErrorState, Meter } from "@/components/ui/states";
import { AgentPortrait, ConnectorMark } from "@/components/kz/portrait";
import { HireStateBadge, LiveDot, RunStatusBadge, TASK_STATUS } from "@/components/kz/status";
import { EventTimeline } from "@/components/kz/events";
import { MemoryPanel } from "@/components/kz/memory";
import { RunsTable } from "@/components/kz/runs-table";
import { TrailTab } from "@/components/kz/trail";
import { ConnectIdePanel } from "@/components/kz/ide-panel";
import { HireArtifacts } from "@/components/kz/artifacts";
import { NeedsSetupBadge, NeedsSetupCard } from "@/components/kz/needs-setup";
import { LearnerMode } from "@/components/kz/learner";

/** Mirrors @kazini/shared AssignTaskInput (title 1–200, description ≤ 20k) in zod 4 for the form resolver. */
const AssignForm = z.object({ title: z.string().trim().min(1).max(200), description: z.string().max(20_000).default("") });
type AssignValues = z.input<typeof AssignForm>;

function Composer({ hire, onAssigned }: { hire: HireDetail; onAssigned: (runId: string) => void }) {
  const qc = useQueryClient();
  const canAssign = useCan("hires.assign");
  const { register, handleSubmit, reset, formState: { errors } } = useForm<AssignValues>({ resolver: zodResolver(AssignForm), defaultValues: { title: "", description: "" } });
  const assign = useMutation({
    mutationFn: (v: AssignValues) => api.hires.assign(hire.id, { title: v.title, description: v.description ?? "" }),
    onSuccess: ({ runId }) => { reset(); toast.success(`Assigned to ${hire.displayName}`); qc.invalidateQueries({ queryKey: ["tasks"] }); qc.invalidateQueries({ queryKey: qk.hire(hire.id) }); onAssigned(runId); },
    onError: (e: Error) => toast.error(e.message),
  });
  const disabled = !canAssign || hire.status !== "active";
  const money = useCan("benefits.view");
  return (
    <form onSubmit={handleSubmit((v) => assign.mutate(v))} className="rounded-lg border border-border bg-surface shadow-xs focus-within:border-border-strong">
      <label htmlFor="task-title" className="sr-only">Task title</label>
      <input id="task-title" {...register("title")} disabled={disabled} placeholder={disabled ? (hire.status !== "active" ? `${hire.displayName} is ${hire.status}. Resume to assign work.` : "Your role can't assign tasks.") : `What should ${hire.displayName} work on?`}
        aria-invalid={errors.title ? true : undefined} className="h-11 w-full rounded-t-lg bg-transparent px-4 text-md font-medium text-fg outline-none placeholder:font-normal placeholder:text-fg-faint" />
      <label htmlFor="task-desc" className="sr-only">Details</label>
      <textarea id="task-desc" {...register("description")} disabled={disabled} rows={3} placeholder="Add context, sources, the format you want back and any deadline."
        className="block w-full resize-none bg-transparent px-4 pb-2 text-sm text-fg outline-none placeholder:text-fg-faint" />
      <div className="flex items-center justify-between gap-3 border-t border-border-subtle px-3 py-2">
        <p className="text-xs text-fg-subtle">{errors.title ? <span className="text-danger" role="alert">Give the task a title.</span> : money ? <>Billed at {kes(hire.template.hourlyRateKes)}/h of active work. {kes(hire.budgetCapKes - hire.spentKes)} left in budget.</> : <>{hoursNum(hire.budgetHoursRemaining)} budget hours left. Only active work counts.</>}</p>
        <Button type="submit" variant="primary" size="sm" loading={assign.isPending} disabled={disabled}><Send />Assign task</Button>
      </div>
    </form>
  );
}

function LiveRun({ runId }: { runId: string }) {
  const run = useRunStream(runId);
  if (!run.data) return <Skeleton className="h-32 rounded-lg" />;
  return (
    <Card>
      <CardHeader title={<span className="flex items-center gap-2">{run.isLive && <LiveDot />}{run.data.taskTitle ?? "Current run"}</span>} description={`Started ${relTime(run.data.startedAt ?? run.data.createdAt)}`}
        actions={<><RunStatusBadge status={run.data.status} /><Button asChild variant="ghost" size="sm"><Link href={`/runs/${runId}`}>Open run</Link></Button></>} />
      <div className="max-h-[420px] overflow-y-auto px-4 pb-2 scrollbar-thin"><EventTimeline events={run.data.events.slice(-12)} compactMode emptyText="Queued. The agent will pick this up in a moment." /></div>
    </Card>
  );
}

function TaskList({ tasks }: { tasks: Task[] }) {
  if (!tasks.length) return <EmptyState compact icon={<ListChecks />} title="No tasks yet" description="Assign the first one above." />;
  return (
    <ul className="divide-y divide-border-subtle">
      {tasks.map((t) => (
        <li key={t.id} className="flex items-start gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-fg">{t.title}</p>
            {t.result?.summary ? <p className="mt-0.5 text-sm text-fg-muted">{t.result.summary}</p> : t.description ? <p className="mt-0.5 line-clamp-1 text-sm text-fg-subtle">{t.description}</p> : null}
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1"><Badge tone={TASK_STATUS[t.status].tone}>{TASK_STATUS[t.status].label}</Badge><span className="text-xs text-fg-subtle">{relTime(t.updatedAt)}</span></div>
        </li>
      ))}
    </ul>
  );
}

function EditHireSheet({ hire, open, onOpenChange }: { hire: HireDetail; open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const canAuto = useCan("org.manage");
  const connectors = useConnectors();
  const credentials = useCredentials();
  const money = useCan("benefits.view");
  const [budget, setBudget] = useState(String(hire.budgetCapKes));
  const [grants, setGrants] = useState(hire.toolGrants);
  const [auto, setAuto] = useState(hire.autoApprove);
  const harnesses = useHarnesses();
  const canSwitchHarness = hire.harness === "opencode" || hire.harness === "handsfree"; // native agents have no workspace to switch
  const [harness, setHarness] = useState<"opencode" | "handsfree">(hire.harness === "handsfree" ? "handsfree" : "opencode");
  const save = useMutation({
    // Budgets are money: only roles with benefits.view change them (the api enforces it too).
    mutationFn: () => api.hires.update(hire.id, { ...(money ? { budgetCapKes: Number(budget) } : {}), toolGrants: grants, ...(canAuto ? { autoApprove: auto } : {}), ...(canSwitchHarness && harness !== (hire.harness === "handsfree" ? "handsfree" : "opencode") ? { harness } : {}) }),
    onSuccess: () => { toast.success("Changes saved"); qc.invalidateQueries({ queryKey: ["hires"] }); onOpenChange(false); },
    onError: (e: Error) => toast.error(e.message),
  });
  const budgetErr = !money ? undefined : !(Number(budget) > 0) ? "Set a budget above zero" : Number(budget) < hire.spentKes ? `Already spent ${kes(hire.spentKes)}; the cap can't be lower.` : undefined;
  const allActions = (connectors.data ?? []).flatMap((c) => c.actions.map((a) => ({ c, a })));
  const tpl = hire.template;
  const relevant = allActions.filter(({ c, a }) => hire.toolGrants.some((g) => g.connector === c.key && g.action === a.key) || grants.some((g) => g.connector === c.key && g.action === a.key));
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <SheetContent title={`Edit ${hire.displayName}`} description={money ? `${tpl.name} · budget, tools and approvals` : `${tpl.name} · tools and approvals`} footer={<><Button onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" disabled={!!budgetErr} loading={save.isPending} onClick={() => save.mutate()}>Save changes</Button></>}>
        <div className="space-y-6">
          {money ? <Field label="Budget cap" error={budgetErr} help={`${kes(hire.spentKes)} spent so far.`}><Input type="number" className="tnum" leading={<span className="text-xs font-medium">KES</span>} value={budget} onChange={(e) => setBudget(e.target.value)} /></Field>
            : <div className="rounded-lg border border-border bg-surface-2 p-3"><p className="text-sm font-medium text-fg">Budget</p><BudgetHours className="mt-2" used={hire.budgetHoursUsed} total={hire.budgetHours} remaining={hire.budgetHoursRemaining} /><p className="mt-2 text-xs text-fg-subtle">Ask an admin to change the budget.</p></div>}
          {canSwitchHarness && <HarnessSelect id="edit-harness" value={harness} onChange={setHarness} recommended={(harnesses.data?.strongModels ?? []).includes(hire.template.model ?? "")} model={hire.template.model} handsfreeEnabled={harnesses.data?.items.find((h) => h.id === "handsfree")?.enabled ?? true} />}
          <fieldset>
            <legend className="text-sm font-medium text-fg">Tool grants</legend>
            <ul className="mt-2 divide-y divide-border rounded-lg border border-border">
              {relevant.map(({ c, a }) => {
                const g = grants.find((x) => x.connector === c.key && x.action === a.key);
                const creds = (credentials.data ?? []).filter((x) => x.connector === c.key);
                return (
                  <li key={c.key + a.key} className="flex items-center gap-3 p-3">
                    <Checkbox checked={!!g} aria-label={`${a.name} in ${c.name}`} onCheckedChange={(v) => setGrants((gs) => v ? [...gs, { connector: c.key, action: a.key }] : gs.filter((x) => !(x.connector === c.key && x.action === a.key)))} />
                    <ConnectorMark name={c.name} category={c.category} icon={c.icon} iconType={c.iconType} size={26} />
                    <span className="min-w-0 flex-1 text-sm"><span className="block font-medium text-fg">{a.name}</span><span className="text-xs text-fg-subtle">{c.name}</span></span>
                    {a.risk === "high" && <Badge tone="warning">High risk</Badge>}
                    {g && creds.length > 0 && <div className="w-40"><Select size="sm" aria-label="Credential" value={g.credentialId} onValueChange={(v) => setGrants((gs) => gs.map((x) => x === g ? { ...x, credentialId: v } : x))} placeholder="Credential" options={creds.map((x) => ({ value: x.id, label: x.name }))} /></div>}
                  </li>
                );
              })}
            </ul>
          </fieldset>
          <div className="flex items-start gap-3 rounded-lg border border-border p-3.5">
            <div className="flex-1"><p className="text-sm font-medium text-fg">Act without approval</p><p className="text-xs text-fg-subtle">{canAuto ? "High-risk actions run without asking anyone. Audited." : "Only owners and admins can change this."}</p></div>
            <Switch checked={auto} disabled={!canAuto} onCheckedChange={setAuto} aria-label="Act without approval" />
          </div>
        </div>
      </SheetContent>
    </D.Root>
  );
}

export default function HireDetailPage() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const canManage = useCan("hires.manage");
  const money = useCan("benefits.view");
  const hire = useQuery({ queryKey: qk.hire(id), queryFn: () => api.hires.get(id), refetchInterval: LIVE_MS });
  const tasks = useQuery({ queryKey: qk.tasks({ hireId: id }), queryFn: () => api.tasks.list({ hireId: id }), refetchInterval: LIVE_MS });
  const [liveRunId, setLiveRunId] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const update = useMutation({
    mutationFn: (status: "active" | "paused") => api.hires.update(id, { status }),
    onSuccess: (h) => { toast.success(h.status === "paused" ? `${h.displayName} is paused` : `${h.displayName} is back at work`); qc.invalidateQueries({ queryKey: ["hires"] }); },
    onError: (e: Error) => toast.error(e.message),
  });
  const release = useMutation({
    mutationFn: () => api.hires.release(id),
    onSuccess: (h) => { toast.success(`${h.displayName} was released`, { description: "Their memory and history are kept for audit." }); setReleasing(false); qc.invalidateQueries({ queryKey: ["hires"] }); },
    onError: (e: Error) => toast.error(e.message),
  });

  if (hire.error) return <Page><ErrorState error={hire.error} onRetry={() => hire.refetch()} /></Page>;
  const h = hire.data;
  if (!h) return <Page><Skeleton className="h-20 rounded-lg" /><Skeleton className="mt-6 h-24 rounded-lg" /><Skeleton className="mt-6 h-80 rounded-lg" /></Page>;
  const isLearner = !!h.template.features?.includes("learner");
  const isGateway = !!h.template.features?.includes("gateway");
  const activeRun = liveRunId ?? h.recentRuns.find((r) => ["running", "waiting_approval", "queued"].includes(r.status))?.id ?? null;

  return (
    <Page>
      <Link href="/team" className="mb-5 inline-flex items-center gap-1.5 text-sm text-fg-subtle hover:text-fg"><ArrowLeft className="size-3.5" />My team</Link>
      <header className="flex flex-col gap-4 sm:flex-row sm:items-center">
        <AgentPortrait seed={h.id} category={h.template.category} size={64} name={h.displayName} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2"><h1 className="display text-2xl text-fg">{h.displayName}</h1><HireStateBadge hire={h} /><HarnessTag harness={h.harness} /><NeedsSetupBadge hireId={h.id} /></div>
          <p className="text-md text-fg-muted"><Link href={`/hire/${h.templateId}`} className="hover:underline">{h.template.name}</Link> <span className="text-fg-subtle">· hired {dateShort(h.createdAt)}</span></p>
        </div>
        {canManage && h.status !== "released" && (
          <div className="flex items-center gap-2">
            {h.status === "active" ? <Button onClick={() => update.mutate("paused")} loading={update.isPending}><CirclePause />Pause</Button> : <Button onClick={() => update.mutate("active")} loading={update.isPending}><CirclePlay />Resume</Button>}
            <Button onClick={() => setEditing(true)}><Settings2 />Edit</Button>
            <Menu>
              <MenuTrigger asChild><Button size="icon" aria-label="More actions"><MoreHorizontal /></Button></MenuTrigger>
              <MenuContent><MenuItem icon={<Activity />} onSelect={() => document.getElementById("tab-runs")?.click()}>View all runs</MenuItem><MenuSeparator /><MenuItem icon={<UserMinus />} danger onSelect={() => setReleasing(true)}>Release from team</MenuItem></MenuContent>
            </Menu>
          </div>
        )}
      </header>

      <Card className="mt-6 grid grid-cols-2 gap-px overflow-hidden bg-border md:grid-cols-[1.5fr_1fr_1fr_1fr] [&>*]:bg-surface">
        <div className="col-span-2 px-5 py-4 md:col-span-1">
          <p className="text-sm text-fg-subtle">Budget used</p>
          {money ? (<>
            <p className="tnum mt-1 text-xl font-semibold text-fg">{kes(h.spentKes)} <span className="text-sm font-normal text-fg-subtle">of {kes(h.budgetCapKes)}</span></p>
            <Meter className="mt-2" value={h.spentKes} max={h.budgetCapKes} label="Budget used" />
          </>) : (<>
            <p className="tnum mt-1 text-xl font-semibold text-fg">{hoursNum(h.budgetHoursUsed)} h <span className="text-sm font-normal text-fg-subtle">of {hoursNum(h.budgetHours)} h · {hoursNum(h.budgetHoursRemaining)} h left</span></p>
            <Meter className="mt-2" value={h.budgetHoursUsed} max={h.budgetHours} label="Budget hours used" />
          </>)}
        </div>
        <div className="px-5 py-4"><p className="text-sm text-fg-subtle">Worked</p><p className="tnum mt-1 text-xl font-semibold text-fg">{hours(h.activeSeconds)}</p><p className="tnum text-xs text-fg-subtle">{h.stats.hoursThisMonth} h this month</p></div>
        <div className="px-5 py-4"><p className="text-sm text-fg-subtle">Tasks done</p><p className="tnum mt-1 text-xl font-semibold text-fg">{h.stats.tasksCompleted}</p><p className="tnum text-xs text-fg-subtle">{h.stats.tasksOpen} open</p></div>
        <div className="px-5 py-4"><p className="text-sm text-fg-subtle">Approvals</p><p className="mt-1 text-xl font-semibold text-fg">{h.autoApprove ? "Auto" : "Required"}</p><p className="text-xs text-fg-subtle">{h.autoApprove ? "High-risk actions run unasked" : "High-risk actions wait for you"}</p></div>
      </Card>

      <NeedsSetupCard hireId={h.id} name={h.displayName} />

      <Tabs defaultValue={isLearner ? "learn" : "work"} className="mt-8">
        <TabsList>
          {isLearner && <TabsTrigger value="learn"><GraduationCap />Learn</TabsTrigger>}
          {isGateway && <TabsTrigger value="ide"><KeyRound />Connect your IDE</TabsTrigger>}
          <TabsTrigger value="work"><ListChecks />Work</TabsTrigger>
          <TabsTrigger value="outputs"><FileText />Outputs</TabsTrigger>
          <TabsTrigger value="runs" id="tab-runs"><Activity />Runs</TabsTrigger>
          <TabsTrigger value="access"><Wrench />Tools & access</TabsTrigger>
          <TabsTrigger value="memory"><Brain />What this agent remembers</TabsTrigger>
          <TabsTrigger value="trail"><Footprints />Trail</TabsTrigger>
        </TabsList>
        {isLearner && <TabsContent value="learn" className="pt-6"><LearnerMode hire={h} /></TabsContent>}
        {isGateway && <TabsContent value="ide" className="pt-6"><ConnectIdePanel hireId={h.id} agentName={h.displayName} canManage={canManage} /></TabsContent>}
        <TabsContent value="outputs" className="pt-6"><HireArtifacts hireId={h.id} /></TabsContent>
        <TabsContent value="work" className="grid gap-6 pt-6 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
          <div className="space-y-6">
            <Composer hire={h} onAssigned={setLiveRunId} />
            <Card><CardHeader title="Task history" description="Newest first" />{tasks.isLoading ? <div className="p-4"><Skeleton className="h-24" /></div> : <TaskList tasks={tasks.data ?? []} />}</Card>
          </div>
          <div>{activeRun ? <LiveRun runId={activeRun} /> : <Card><EmptyState compact icon={<Activity />} title="Not working on anything" description={`Assign a task and you'll see ${h.displayName}'s steps here as they happen.`} /></Card>}</div>
        </TabsContent>
        <TabsContent value="runs" className="pt-6"><Card className="overflow-hidden"><RunsTable runs={h.recentRuns} hideRef /></Card></TabsContent>
        <TabsContent value="access" className="pt-6"><GrantsView hire={h} onEdit={canManage ? () => setEditing(true) : undefined} /></TabsContent>
        <TabsContent value="memory" className="pt-6">
          <MemoryPanel query={{ scope: "hire", scopeId: h.id }} scopeIds={[h.id]} description={`Facts, lessons and run summaries ${h.displayName} has built up. Recalled automatically before each task, alongside division, organisation and your personal memories.`} />
        </TabsContent>
        <TabsContent value="trail" className="pt-6"><TrailTab query={{ hireId: h.id }} subject={h.displayName} /></TabsContent>
      </Tabs>

      {editing && <EditHireSheet hire={h} open={editing} onOpenChange={setEditing} />}
      <Dialog open={releasing} onOpenChange={setReleasing}>
        <DialogContent size="sm" title={`Release ${h.displayName}?`} description="They stop all work now and can't be assigned tasks. Spend, runs and memory stay available for audit."
          footer={<><Button onClick={() => setReleasing(false)}>Keep {h.displayName}</Button><Button variant="danger" loading={release.isPending} onClick={() => release.mutate()}>Release</Button></>} />
      </Dialog>
    </Page>
  );
}

function GrantsView({ hire, onEdit }: { hire: HireDetail; onEdit?: () => void }) {
  const connectors = useConnectors();
  const credentials = useCredentials();
  return (
    <Card>
      <CardHeader title="Tools & access" description="The only actions this agent can take. Anything high risk asks a person first unless auto-approve is on." actions={onEdit && <Button size="sm" onClick={onEdit}>Edit access</Button>} />
      <ul className="divide-y divide-border-subtle border-t border-border">
        {hire.toolGrants.map((g) => {
          const c = connectors.data?.find((x) => x.key === g.connector);
          const a = c?.actions.find((x) => x.key === g.action);
          const cred = credentials.data?.find((x) => x.id === g.credentialId);
          return (
            <li key={g.connector + g.action} className="flex items-center gap-3 px-4 py-3">
              <ConnectorMark name={c?.name ?? g.connector} category={c?.category ?? ""} icon={c?.icon} iconType={c?.iconType} />
              <div className="min-w-0 flex-1"><p className="text-sm font-medium text-fg">{a?.name ?? g.action} <span className="font-normal text-fg-subtle">in {c?.name ?? g.connector}</span></p><p className="text-xs text-fg-subtle">{cred ? `Uses ${cred.name} (${cred.maskedHint})` : c?.auth.type === "none" ? "No credential needed" : "No credential selected"}</p></div>
              {a?.risk === "high" ? <Badge tone="warning">{hire.autoApprove ? "High risk, auto-approved" : "High risk, needs approval"}</Badge> : <Badge tone="outline">Read</Badge>}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
