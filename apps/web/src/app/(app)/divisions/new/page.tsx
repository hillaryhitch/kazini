"use client";
import Link from "next/link";
import { Suspense, useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, Network, Plus, Trash2, Wand2 } from "lucide-react";
import { toast } from "sonner";
import { DivisionStructure } from "@kazini/shared";
import { api } from "@/lib/api";
import { qk, useCatalog } from "@/lib/queries";
import { useCan, useMe } from "@/lib/permissions";
import { hoursNum, kes } from "@/lib/format";
import type { DivisionRoleT } from "@/lib/types";
import { Page } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/misc";
import { EmptyState } from "@/components/ui/states";
import { OrgChart } from "@/components/kz/org-chart";
import { cn } from "@/lib/utils";

const STEPS = ["Team", "Goal & budget", "Review"] as const;

function Stepper({ step }: { step: number }) {
  return (
    <ol className="flex items-center gap-2" aria-label="Progress">
      {STEPS.map((s, i) => (
        <li key={s} className="flex items-center gap-2" aria-current={i === step ? "step" : undefined}>
          <span className={cn("flex size-6 items-center justify-center rounded-full border text-xs font-medium tnum", i < step ? "border-accent bg-accent text-accent-fg" : i === step ? "border-fg text-fg" : "border-border text-fg-subtle")}>{i < step ? <Check className="size-3.5" /> : i + 1}</span>
          <span className={cn("text-sm", i === step ? "font-medium text-fg" : "text-fg-subtle")}>{s}</span>
          {i < STEPS.length - 1 && <span className="mx-1 h-px w-8 bg-border" />}
        </li>
      ))}
    </ol>
  );
}

function Wizard() {
  const router = useRouter();
  const params = useSearchParams();
  const me = useMe();
  const qc = useQueryClient();
  const canCreate = useCan("divisions.create");
  const templates = useQuery({ queryKey: qk.divisionTemplates, queryFn: api.catalog.divisions });
  const catalog = useCatalog();
  const [step, setStep] = useState(0);
  const [templateId, setTemplateId] = useState<string | null>(params.get("template"));
  const [roles, setRoles] = useState<DivisionRoleT[]>([]);
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [budget, setBudget] = useState("");
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    if (!templates.data) return;
    const t = templates.data.find((x) => x.id === templateId);
    if (t) { setRoles(t.structure.roles.map((r) => ({ ...r }))); setBudget((b) => b || String(t.defaultBudgetKes)); }
  }, [templateId, templates.data]);

  const tplOf = (id: string) => catalog.data?.find((t) => t.id === id);
  const structure = DivisionStructure.safeParse({ roles });
  const structureError = roles.length === 0 ? "Pick a template or add at least one role." : structure.success ? null : structure.error.issues[0]?.message ?? "Check the roles.";
  const hourly = roles.reduce((s, r) => s + (tplOf(r.templateId)?.hourlyRateKes ?? 0), 0);
  const budgetN = Number(budget);
  const goalErr = !goal.trim() ? "Describe what the division should achieve." : undefined;
  const nameErr = !name.trim() ? "Give the division a name." : undefined;
  const budgetErr = !(budgetN > 0) ? "Set a budget above zero." : budgetN > 50_000_000 ? "Budgets above KES 50M need a platform admin." : undefined;

  const create = useMutation({
    mutationFn: async () => {
      const t = templates.data?.find((x) => x.id === templateId);
      const unchanged = t && JSON.stringify(t.structure.roles) === JSON.stringify(roles);
      const d = await api.divisions.create({ ...(unchanged ? { templateId: t!.id } : { structure: { roles } }), name: name.trim(), goal: goal.trim(), budgetCapKes: budgetN });
      await api.divisions.run(d.id);
      return d;
    },
    onSuccess: (d) => { qc.invalidateQueries({ queryKey: ["divisions"] }); qc.invalidateQueries({ queryKey: ["hires"] }); toast.success(`${d.name} is starting`, { description: `${d.memberCount} agents hired. The lead is planning the work.` }); router.push(`/divisions/${d.id}`); },
    onError: (e: Error) => toast.error(e.message),
  });

  const addRole = () => {
    const lead = roles.find((r) => r.reportsTo === null);
    const first = catalog.data?.[0];
    if (!first) return;
    setTemplateId(null);
    setRoles((rs) => [...rs, { key: `role-${rs.length + 1}`, title: first.name, templateId: first.id, reportsTo: lead ? lead.key : null, responsibilities: "" }]);
  };
  const updateRole = (i: number, patch: Partial<DivisionRoleT>) => { setTemplateId(null); setRoles((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r))); };
  const removeRole = (i: number) => { setTemplateId(null); setRoles((rs) => { const gone = rs[i]!; return rs.filter((_, j) => j !== i).map((r) => (r.reportsTo === gone.key ? { ...r, reportsTo: gone.reportsTo } : r)); }); };

  const preview = useMemo(() => roles.map((r) => { const t = tplOf(r.templateId); return { key: r.key, name: r.title, role: t?.name ?? "", category: t?.category ?? "research", seed: r.key + r.templateId, reportsTo: r.reportsTo }; }), [roles, catalog.data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!canCreate) return <Page><EmptyState icon={<Network />} title="Your role can't start divisions" description="Ask a manager or admin to start one, or to change your role." /></Page>;

  const next = () => {
    setTouched(true);
    if (step === 0 && structureError) return;
    if (step === 1 && (goalErr || nameErr || budgetErr)) return;
    setTouched(false);
    setStep((s) => Math.min(2, s + 1));
  };

  return (
    <Page>
      <Link href="/divisions" className="mb-5 inline-flex items-center gap-1.5 text-sm text-fg-subtle hover:text-fg"><ArrowLeft className="size-3.5" />Divisions</Link>
      <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div><h1 className="display text-2xl text-fg">Start a division</h1><p className="mt-1 text-base text-fg-subtle">Pick a team shape, give it a goal and a budget. We hire every role for you.</p></div>
        <Stepper step={step} />
      </div>

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_400px]">
        <div className="min-w-0">
          {step === 0 && (
            <div className="space-y-6">
              <fieldset>
                <legend className="mb-3 text-sm font-medium text-fg">Start from a template</legend>
                {templates.isLoading ? <Skeleton className="h-28 rounded-lg" /> : (
                  <div className="grid gap-3 sm:grid-cols-3" role="radiogroup">
                    {(templates.data ?? []).map((t) => (
                      <button key={t.id} type="button" role="radio" aria-checked={templateId === t.id} onClick={() => setTemplateId(t.id)}
                        className={cn("rounded-lg border bg-surface p-3.5 text-left shadow-xs transition-colors hover:border-border-strong", templateId === t.id ? "border-accent ring-3 ring-accent-soft" : "border-border")}>
                        <p className="text-sm font-semibold text-fg">{t.name}</p>
                        <p className="mt-1 text-xs text-fg-subtle">{t.structure.roles.length} roles · from {kes(t.defaultBudgetKes)}</p>
                      </button>
                    ))}
                  </div>
                )}
              </fieldset>
              <div>
                <div className="mb-3 flex items-center justify-between">
                  <p className="text-sm font-medium text-fg">Roles {templateId ? "" : <Badge tone="neutral" className="ml-1">Custom</Badge>}</p>
                  <Button size="sm" variant="ghost" onClick={addRole}><Plus />Add role</Button>
                </div>
                {roles.length === 0 ? <Card><EmptyState compact icon={<Wand2 />} title="No roles yet" description="Choose a template above, or add roles one by one." /></Card> : (
                  <Card className="divide-y divide-border">
                    {roles.map((r, i) => (
                      <div key={r.key} className="grid gap-2 p-3 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-center">
                        <Input aria-label="Role title" value={r.title} onChange={(e) => updateRole(i, { title: e.target.value })} />
                        <Select aria-label="Agent" value={r.templateId} onValueChange={(v) => updateRole(i, { templateId: v })} options={(catalog.data ?? []).map((t) => ({ value: t.id, label: t.name, hint: kes(t.hourlyRateKes) }))} />
                        <Select aria-label="Reports to" value={r.reportsTo ?? "__lead"} onValueChange={(v) => updateRole(i, { reportsTo: v === "__lead" ? null : v })}
                          options={[{ value: "__lead", label: "Lead (reports to you)" }, ...roles.filter((x) => x.key !== r.key).map((x) => ({ value: x.key, label: `Reports to ${x.title}` }))]} />
                        <Button size="icon" variant="ghost" aria-label={`Remove ${r.title}`} onClick={() => removeRole(i)}><Trash2 /></Button>
                      </div>
                    ))}
                  </Card>
                )}
                {touched && structureError && <p role="alert" className="mt-2 text-sm text-danger">{structureError}</p>}
              </div>
            </div>
          )}
          {step === 1 && (
            <div className="max-w-xl space-y-5">
              <Field label="Division name" error={touched ? nameErr : undefined}><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Nairobi SME lending opportunity" /></Field>
              <Field label="Goal" error={touched ? goalErr : undefined} help="Be specific about the decision this should support, the deliverable and the deadline. The lead turns this into a plan.">
                <Textarea rows={6} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="Assess whether we should launch… Deliver a board-ready brief with sizing, competitors, risks and a go/no-go recommendation by Friday." />
              </Field>
              <Field label="Budget cap" error={touched ? budgetErr : undefined} help={budgetN > 0 && hourly ? `Roughly ${hoursNum(budgetN / hourly)} hours with everyone working at once, longer in practice.` : "The division stops automatically at the cap."}>
                <Input type="number" className="tnum" leading={<span className="text-xs font-medium">KES</span>} value={budget} onChange={(e) => setBudget(e.target.value)} />
              </Field>
            </div>
          )}
          {step === 2 && (
            <div className="space-y-5">
              <Card className="p-5">
                <dl className="grid gap-4 sm:grid-cols-2">
                  <div><dt className="text-xs text-fg-subtle">Name</dt><dd className="mt-0.5 text-sm font-medium text-fg">{name}</dd></div>
                  <div><dt className="text-xs text-fg-subtle">Budget cap</dt><dd className="tnum mt-0.5 text-sm font-medium text-fg">{kes(budgetN)}</dd></div>
                  <div className="sm:col-span-2"><dt className="text-xs text-fg-subtle">Goal</dt><dd className="mt-0.5 text-sm text-fg-muted">{goal}</dd></div>
                </dl>
              </Card>
              <p className="text-sm text-fg-subtle">Starting hires {roles.length} agents into {me.org.name}, each with its default tools and no auto-approval. High-risk actions will come to Approvals.</p>
            </div>
          )}
          <div className="mt-8 flex items-center gap-2">
            {step > 0 && <Button onClick={() => setStep((s) => s - 1)}>Back</Button>}
            {step < 2 ? <Button variant="primary" onClick={next}>Continue</Button> : <Button variant="primary" loading={create.isPending} onClick={() => create.mutate()}><Network />Hire team and start</Button>}
          </div>
        </div>

        <aside className="lg:sticky lg:top-[76px] lg:self-start">
          <Card className="overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3"><p className="text-sm font-semibold text-fg">Preview</p><p className="tnum text-xs text-fg-subtle">{roles.length} agents</p></div>
            <div className="dot-grid border-y border-border bg-bg/40">
              {preview.length ? <OrgChart members={preview} height={300} interactive={false} /> : <div className="flex h-[300px] items-center justify-center text-sm text-fg-subtle">Your org chart appears here</div>}
            </div>
            <dl className="space-y-2 p-4 text-sm">
              <div className="flex justify-between"><dt className="text-fg-subtle">Combined rate, all working</dt><dd className="tnum font-medium text-fg">{kes(hourly)}/h</dd></div>
              <div className="flex justify-between"><dt className="text-fg-subtle">Budget cap</dt><dd className="tnum font-medium text-fg">{budgetN > 0 ? kes(budgetN) : "Not set"}</dd></div>
              <p className="pt-1 text-xs text-fg-subtle">You pay only for active agent time. Members idle while others work cost nothing.</p>
            </dl>
          </Card>
        </aside>
      </div>
    </Page>
  );
}

export default function NewDivisionPage() {
  return <Suspense><Wizard /></Suspense>;
}
