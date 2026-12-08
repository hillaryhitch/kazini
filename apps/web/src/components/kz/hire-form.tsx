"use client";
import { useMemo } from "react";
import { Controller, useFieldArray, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import Link from "next/link";
import { AlertTriangle, Lock } from "lucide-react";
import { CreateHireInput } from "@kazini/shared";
import type { AgentTemplate, Connector, Credential } from "@/lib/types";
import { kes, hoursNum } from "@/lib/format";
import { Field, Input, Label } from "@/components/ui/input";
import { Checkbox, Switch } from "@/components/ui/misc";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { ConnectorMark } from "./portrait";
import { cn } from "@/lib/utils";
import { HarnessSelect } from "./harness-select";

export const HireFormSchema = z.object({
  displayName: z.string().trim().max(80, "Keep the name under 80 characters").optional(),
  budgetCapKes: z.coerce.number({ error: "Enter a budget in KES" }).positive("Set a budget above zero").max(10_000_000, "Budgets above KES 10,000,000 need a platform admin"),
  grants: z.array(z.object({ connector: z.string(), action: z.string(), enabled: z.boolean(), credentialId: z.string().optional() })),
  autoApprove: z.boolean(),
  harness: z.enum(["opencode", "handsfree"]).optional(),
});
export type HireFormValues = z.input<typeof HireFormSchema>;

const NAMES = ["Nova", "Orbit", "Cipher", "Echo", "Prism", "Beacon", "Radar", "Tensor", "Compass", "Halo"];

export function HireForm({ template, connectors, credentials, canAutoApprove, onSubmit, formId = "hire-form", strongModels = [], handsfreeEnabled = true }: {
  template: AgentTemplate; connectors: Connector[]; credentials: Credential[]; canAutoApprove: boolean;
  /** Models the org calls strong: Handsfree is pre-selected (not forced) when the agent's model is one of them. */
  strongModels?: string[]; handsfreeEnabled?: boolean;
  onSubmit: (input: (typeof CreateHireInput)["_output"]) => void | Promise<void>; formId?: string;
}) {
  const selectable = template.harness === "opencode" || template.harness === "handsfree";
  const recommended = selectable && strongModels.includes(template.model);
  const suggestion = NAMES[template.id.charCodeAt(template.id.length - 1) % NAMES.length];
  const { register, control, handleSubmit, formState: { errors } } = useForm<HireFormValues>({
    resolver: zodResolver(HireFormSchema),
    defaultValues: {
      displayName: "",
      budgetCapKes: undefined as unknown as number,
      grants: template.defaultTools.map((g) => ({ connector: g.connector, action: g.action, enabled: true, credentialId: undefined })),
      autoApprove: false,
      harness: selectable ? (recommended ? "handsfree" : template.harness === "handsfree" ? "handsfree" : "opencode") : undefined,
    },
  });
  const { fields } = useFieldArray({ control, name: "grants" });
  const grants = useWatch({ control, name: "grants" });
  const budget = Number(useWatch({ control, name: "budgetCapKes" })) || 0;
  const autoApprove = useWatch({ control, name: "autoApprove" });

  const actionInfo = (c: string, a: string) => {
    const conn = connectors.find((x) => x.key === c);
    return { conn, action: conn?.actions.find((x) => x.key === a) };
  };
  const highRiskEnabled = useMemo(() => (grants ?? []).filter((g) => g.enabled && actionInfo(g.connector, g.action).action?.risk === "high"), [grants, connectors]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = handleSubmit(async (v) => {
    const parsed = HireFormSchema.parse(v);
    const input = CreateHireInput.parse({
      templateId: template.id,
      ...(parsed.displayName ? { displayName: parsed.displayName } : {}),
      budgetCapKes: parsed.budgetCapKes,
      toolGrants: parsed.grants.filter((g) => g.enabled).map((g) => ({ connector: g.connector, action: g.action, ...(g.credentialId ? { credentialId: g.credentialId } : {}) })),
      autoApprove: canAutoApprove ? parsed.autoApprove : false,
      ...(selectable && parsed.harness ? { harness: parsed.harness } : {}),
    });
    await onSubmit(input);
  });

  return (
    <form id={formId} onSubmit={submit} noValidate className="space-y-6">
      <Field label="Name" optional help="What your team will call this agent in tasks, chats and reports.">
        <Input placeholder={`e.g. ${suggestion}`} {...register("displayName")} />
      </Field>

      <div>
        <Field label="Budget cap" error={errors.budgetCapKes?.message} help={budget > 0 ? <>About <b className="tnum font-medium text-fg-muted">{hoursNum(budget / template.hourlyRateKes)} hours</b> of work at {kes(template.hourlyRateKes)} an hour. Work stops automatically at the cap.</> : "Work stops automatically when the cap is reached."}>
          <Input type="number" inputMode="numeric" min={1} step={500} placeholder="25,000" className="tnum" leading={<span className="text-xs font-medium">KES</span>} {...register("budgetCapKes")} />
        </Field>
      </div>

      {selectable && (
        <Controller control={control} name="harness" render={({ field }) => (
          <HarnessSelect value={(field.value ?? "opencode") as "opencode" | "handsfree"} onChange={field.onChange} recommended={recommended} model={template.model} handsfreeEnabled={handsfreeEnabled} />
        )} />
      )}

      <fieldset>
        <legend className="text-sm font-medium text-fg">Tools this agent may use</legend>
        <p className="mt-0.5 text-xs text-fg-subtle">Least privilege: the agent can only call what you tick here. Actions marked high risk always ask a person first.</p>
        <ul className="mt-3 divide-y divide-border rounded-lg border border-border">
          {fields.map((f, i) => {
            const { conn, action } = actionInfo(f.connector, f.action);
            const enabled = grants?.[i]?.enabled;
            const needsCred = conn ? conn.auth.type !== "none" : false;
            const creds = credentials.filter((c) => c.connector === f.connector);
            return (
              <li key={f.id} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <Controller control={control} name={`grants.${i}.enabled`} render={({ field }) => (
                    <Checkbox id={`grant-${i}`} checked={field.value} onCheckedChange={(v) => field.onChange(v === true)} aria-label={`Allow ${action?.name ?? f.action} in ${conn?.name ?? f.connector}`} />
                  )} />
                  <ConnectorMark name={conn?.name ?? f.connector} category={conn?.category ?? ""} icon={conn?.icon} iconType={conn?.iconType} size={28} />
                  <label htmlFor={`grant-${i}`} className="min-w-0">
                    <span className="block truncate text-sm font-medium text-fg">{action?.name ?? f.action}</span>
                    <span className="block truncate text-xs text-fg-subtle">{conn?.name ?? f.connector}</span>
                  </label>
                  {action?.risk === "high" ? <Badge tone="warning" className="ml-auto sm:ml-2">High risk</Badge> : <Badge tone="outline" className="ml-auto sm:ml-2">Read</Badge>}
                </div>
                {needsCred && (
                  <div className={cn("w-full sm:w-52", !enabled && "opacity-50")}>
                    {creds.length ? (
                      <Controller control={control} name={`grants.${i}.credentialId`} render={({ field }) => (
                        <Select size="sm" aria-label={`Credential for ${conn?.name}`} disabled={!enabled} value={field.value} onValueChange={field.onChange} placeholder="Choose credential" options={creds.map((c) => ({ value: c.id, label: c.name }))} />
                      )} />
                    ) : (
                      <p className="flex items-center gap-1.5 text-xs text-fg-subtle"><Lock className="size-3" />No {conn?.name} credential. <Link href="/connectors" className="text-accent-text hover:underline">Add one</Link></p>
                    )}
                  </div>
                )}
              </li>
            );
          })}
          {fields.length === 0 && <li className="p-3 text-sm text-fg-subtle">This agent works from its own knowledge only.</li>}
        </ul>
      </fieldset>

      <div className="rounded-lg border border-border p-3.5">
        <div className="flex items-start gap-3">
          <div className="flex-1">
            <Label htmlFor="auto-approve">Let this agent act without approval</Label>
            <p className="mt-0.5 text-xs text-fg-subtle">{canAutoApprove ? "Off by default. High-risk actions such as sending, paying or writing to other systems will run immediately." : "Only owners and admins can turn this on."}</p>
          </div>
          <Controller control={control} name="autoApprove" render={({ field }) => (
            <Switch id="auto-approve" checked={field.value} onCheckedChange={field.onChange} disabled={!canAutoApprove} />
          )} />
        </div>
        {autoApprove && canAutoApprove && (
          <div role="alert" className="mt-3 flex gap-2.5 rounded-md bg-warning-soft p-3 text-sm text-fg-muted">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
            <div>
              <p className="font-medium text-fg">No one will be asked before these run:</p>
              {highRiskEnabled.length ? (
                <ul className="mt-1 list-disc pl-4 text-sm">
                  {highRiskEnabled.map((g) => { const { conn, action } = actionInfo(g.connector, g.action); return <li key={g.connector + g.action}>{action?.name} in {conn?.name}</li>; })}
                </ul>
              ) : <p className="mt-1">None of the ticked tools are high risk today, but any you add later will also run without approval.</p>}
              <p className="mt-1.5 text-xs text-fg-subtle">This change is recorded in the audit log under your name.</p>
            </div>
          </div>
        )}
      </div>
    </form>
  );
}
