"use client";
import { useMemo, useState } from "react";
import { Plus, Trash2, UserPlus, Users } from "lucide-react";
import type { AgentTemplate, CustomDivisionInput, CustomMember, Hire } from "@/lib/types";
import { kes } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Segmented } from "@/components/ui/misc";
import { AgentPortrait } from "@/components/kz/portrait";

export const DEFAULT_NEW_HIRE_HOURS = 20;

/** A row in the builder: an existing hire, or a new one from a catalogue template with an hours budget. */
export interface MemberDraft { id: string; mode: "existing" | "new"; hireId: string; templateId: string; displayName: string; hours: string; responsibilities: string }

export const blankMember = (id: string, mode: MemberDraft["mode"] = "new"): MemberDraft => ({ id, mode, hireId: "", templateId: "", displayName: "", hours: String(DEFAULT_NEW_HIRE_HOURS), responsibilities: "" });

export function toMember(m: MemberDraft): CustomMember {
  const responsibilities = m.responsibilities.trim() || undefined;
  if (m.mode === "existing") return { hireId: m.hireId, ...(responsibilities ? { responsibilities } : {}) };
  const hours = Number(m.hours);
  return { templateId: m.templateId, ...(m.displayName.trim() ? { displayName: m.displayName.trim() } : {}), hours: hours > 0 ? hours : DEFAULT_NEW_HIRE_HOURS, ...(responsibilities ? { responsibilities } : {}) };
}

export function memberError(m: MemberDraft): string | null {
  if (m.mode === "existing") return m.hireId ? null : "Pick an agent you have already hired.";
  if (!m.templateId) return "Pick an agent to hire.";
  const h = Number(m.hours);
  return h >= 1 && h <= 2000 ? null : "Hours must be between 1 and 2000.";
}

/** Validation for the whole form. Returns the first problem, or null when it can be submitted. */
export function validateDivision(name: string, goal: string, lead: MemberDraft, specialists: MemberDraft[]): string | null {
  if (!name.trim()) return "Give the division a name.";
  if (!goal.trim()) return "Describe what the division should achieve.";
  const all = [lead, ...specialists];
  if (specialists.length === 0) return "Add at least one specialist.";
  const bad = all.find((m) => memberError(m));
  if (bad) return memberError(bad);
  const ids = all.filter((m) => m.mode === "existing").map((m) => m.hireId);
  if (new Set(ids).size !== ids.length) return "An agent can only appear once.";
  return null;
}

export function buildInput(name: string, goal: string, lead: MemberDraft, specialists: MemberDraft[]): CustomDivisionInput {
  return { name: name.trim(), goal: goal.trim(), lead: toMember(lead), specialists: specialists.map(toMember) };
}

/** Combined hourly rate (everyone working) and the budget of the new hires at list rates. Each agent is billed for its own minutes at its own rate. */
export function estimate(all: MemberDraft[], hires: Hire[], templates: AgentTemplate[]) {
  let hourly = 0, newHireBudget = 0, newHires = 0;
  for (const m of all) {
    if (m.mode === "existing") { hourly += hires.find((h) => h.id === m.hireId)?.template.hourlyRateKes ?? 0; continue; }
    const rate = templates.find((t) => t.id === m.templateId)?.hourlyRateKes ?? 0;
    hourly += rate; newHires += 1; newHireBudget += rate * (Number(m.hours) > 0 ? Number(m.hours) : DEFAULT_NEW_HIRE_HOURS);
  }
  return { hourly, newHireBudget, newHires };
}

function MemberRow({ label, m, onChange, onRemove, hires, templates, taken, canHire, money }: {
  label: string; m: MemberDraft; onChange: (p: Partial<MemberDraft>) => void; onRemove?: () => void; hires: Hire[]; templates: AgentTemplate[]; taken: Set<string>; canHire: boolean; money: boolean;
}) {
  const free = hires.filter((h) => h.status === "active" && !h.divisionId && (!taken.has(h.id) || h.id === m.hireId));
  const rate = m.mode === "new" ? templates.find((t) => t.id === m.templateId)?.hourlyRateKes : hires.find((h) => h.id === m.hireId)?.template.hourlyRateKes;
  const tpl = templates.find((t) => t.id === m.templateId);
  return (
    <div className="space-y-3 p-4" data-testid={`member-${m.id}`}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <AgentPortrait seed={m.hireId || m.templateId || m.id} category={tpl?.category ?? hires.find((h) => h.id === m.hireId)?.template.category ?? "research"} size={28} ring name={label} />
          <p className="text-sm font-semibold text-fg">{label}</p>
        </div>
        <div className="flex items-center gap-2">
          <Segmented label={`${label} source`} value={m.mode} onChange={(v) => onChange({ mode: v })}
            options={canHire ? [{ value: "new", label: "Hire new" }, { value: "existing", label: "Already hired" }] : [{ value: "existing", label: "Already hired" }]} />
          {onRemove && <Button size="icon" variant="ghost" aria-label={`Remove ${label}`} onClick={onRemove}><Trash2 /></Button>}
        </div>
      </div>
      {m.mode === "existing" ? (
        <Field label="Agent">
          <Select aria-label={`${label} agent`} value={m.hireId} onValueChange={(v) => onChange({ hireId: v })} placeholder={free.length ? "Pick a hired agent" : "No free agents, hire a new one"}
            options={free.map((h) => ({ value: h.id, label: h.displayName, hint: money ? `${kes(h.template.hourlyRateKes)}/h` : h.template.title }))} />
        </Field>
      ) : (
        <div className="grid gap-3 sm:grid-cols-[1.4fr_1fr_110px]">
          <Field label="Agent">
            <Select aria-label={`${label} template`} value={m.templateId} onValueChange={(v) => onChange({ templateId: v })} placeholder="Pick an agent to hire"
              options={templates.map((t) => ({ value: t.id, label: t.name, hint: money ? `${kes(t.hourlyRateKes)}/h` : undefined }))} />
          </Field>
          <Field label="Name" optional><Input aria-label={`${label} name`} value={m.displayName} onChange={(e) => onChange({ displayName: e.target.value })} placeholder={tpl?.name ?? "Defaults to the role"} /></Field>
          <Field label="Hours"><Input aria-label={`${label} hours`} type="number" min={1} className="tnum" value={m.hours} onChange={(e) => onChange({ hours: e.target.value })} /></Field>
        </div>
      )}
      <Field label="Responsibilities" optional>
        <Textarea aria-label={`${label} responsibilities`} rows={2} value={m.responsibilities} onChange={(e) => onChange({ responsibilities: e.target.value })}
          placeholder={m.id === "lead" ? "Plans the work, delegates, reviews and reports back." : "What this specialist owns."} />
      </Field>
      {money && rate !== undefined && <p className="tnum text-xs text-fg-subtle">Billed only for its own active minutes at {kes(rate)}/h.</p>}
    </div>
  );
}

export function CustomDivisionForm({ hires, templates, canHire, money, submitting, error, onSubmit }: {
  hires: Hire[]; templates: AgentTemplate[]; canHire: boolean; money: boolean; submitting: boolean; error?: string | null; onSubmit: (input: CustomDivisionInput) => void;
}) {
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [lead, setLead] = useState<MemberDraft>(() => blankMember("lead", canHire ? "new" : "existing"));
  const [specs, setSpecs] = useState<MemberDraft[]>(() => [blankMember("s1", canHire ? "new" : "existing")]);
  const [seq, setSeq] = useState(2);
  const [touched, setTouched] = useState(false);

  const all = [lead, ...specs];
  const problem = validateDivision(name, goal, lead, specs);
  const taken = useMemo(() => new Set(all.filter((m) => m.mode === "existing" && m.hireId).map((m) => m.hireId)), [lead, specs]); // eslint-disable-line react-hooks/exhaustive-deps
  const est = estimate(all, hires, templates);

  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_360px]">
      <form className="min-w-0 space-y-6" onSubmit={(e) => { e.preventDefault(); setTouched(true); if (!problem) onSubmit(buildInput(name, goal, lead, specs)); }} noValidate>
        <Card className="space-y-4 p-5">
          <Field label="Division name" error={touched && !name.trim() ? "Give the division a name." : undefined}><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Nairobi SME lending opportunity" /></Field>
          <Field label="Goal" error={touched && !goal.trim() ? "Describe what the division should achieve." : undefined} help="The decision it should support, the deliverable and the deadline. The lead turns this into a plan.">
            <Textarea rows={4} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="Assess whether we should launch… Deliver a board-ready brief by Friday." />
          </Field>
        </Card>

        <section aria-label="Lead">
          <p className="mb-2 text-sm font-medium text-fg">Lead</p>
          <Card><MemberRow label="Lead" m={lead} onChange={(p) => setLead({ ...lead, ...p })} hires={hires} templates={templates} taken={taken} canHire={canHire} money={money} /></Card>
        </section>

        <section aria-label="Specialists">
          <div className="mb-2 flex items-center justify-between">
            <p className="text-sm font-medium text-fg">Specialists</p>
            <Button type="button" size="sm" variant="ghost" onClick={() => { setSpecs((s) => [...s, blankMember(`s${seq}`, canHire ? "new" : "existing")]); setSeq((n) => n + 1); }}><Plus />Add specialist</Button>
          </div>
          <Card className="divide-y divide-border">
            {specs.map((m, i) => (
              <MemberRow key={m.id} label={`Specialist ${i + 1}`} m={m} onChange={(p) => setSpecs((s) => s.map((x) => (x.id === m.id ? { ...x, ...p } : x)))}
                onRemove={specs.length > 1 ? () => setSpecs((s) => s.filter((x) => x.id !== m.id)) : undefined} hires={hires} templates={templates} taken={taken} canHire={canHire} money={money} />
            ))}
          </Card>
        </section>

        {(error || (touched && problem)) && <p role="alert" className="text-sm text-danger">{error ?? problem}</p>}
        <Button type="submit" variant="primary" loading={submitting}><Users />Build division</Button>
      </form>

      <aside className="lg:sticky lg:top-[76px] lg:self-start">
        <Card className="space-y-3 p-4">
          <p className="text-sm font-semibold text-fg">Summary</p>
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between"><dt className="text-fg-subtle">Agents</dt><dd className="tnum font-medium text-fg">{all.length}</dd></div>
            <div className="flex justify-between"><dt className="text-fg-subtle">New hires</dt><dd className="tnum font-medium text-fg">{est.newHires}</dd></div>
            {money && <div className="flex justify-between"><dt className="text-fg-subtle">Combined rate, all working</dt><dd className="tnum font-medium text-fg">{kes(est.hourly)}/h</dd></div>}
            {money && est.newHires > 0 && <div className="flex justify-between"><dt className="text-fg-subtle">New-hire budgets</dt><dd className="tnum font-medium text-fg">{kes(est.newHireBudget)}</dd></div>}
          </dl>
          <p className="flex gap-2 text-xs text-fg-subtle"><UserPlus className="mt-0.5 size-3.5 shrink-0" />New hires start with {DEFAULT_NEW_HIRE_HOURS} hours unless you change it. Each agent is billed for its own minutes at its own rate, and idle members cost nothing.</p>
        </Card>
      </aside>
    </div>
  );
}
