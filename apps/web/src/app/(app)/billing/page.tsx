"use client";
import { Fragment } from "react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, FileText, Network, Plus, Receipt, Workflow as WorkflowIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { qk } from "@/lib/queries";
import { Can, useCan, useMe } from "@/lib/permissions";
import { compact, dateShort, hoursNum, kes, num, pct, usd } from "@/lib/format";
import type { BillingSummary, Invoice, SpendLine } from "@/lib/types";
import { Page, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader } from "@/components/ui/card";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Segmented, Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { TwoSeriesChart } from "@/components/kz/charts";
import { cn } from "@/lib/utils";

type Range = "7" | "30" | "90";
function rangeOf(days: Range) {
  const to = new Date();
  const from = new Date(to.getTime() - Number(days) * 864e5);
  return { from: from.toISOString(), to: to.toISOString() };
}

function Totals({ s }: { s: BillingSummary }) {
  const t = s.totals;
  const margin = t.chargeKes ? t.marginKes / t.chargeKes : 0;
  const cheaper = t.humanEquivalentKes ? 1 - t.chargeKes / t.humanEquivalentKes : 0;
  return (
    <Card className="grid grid-cols-2 gap-px overflow-hidden bg-border lg:grid-cols-[1.4fr_1fr_1fr_1fr_1.4fr] [&>*]:bg-surface">
      <div className="col-span-2 px-5 py-4 lg:col-span-1">
        <p className="text-sm text-fg-subtle">Charged</p>
        <p className="tnum mt-1 text-3xl font-semibold tracking-tight text-fg">{kes(t.chargeKes)}</p>
        <p className="tnum text-xs text-fg-subtle">{num(t.runs)} runs{t.llmCalls ? `, ${num(t.llmCalls)} model calls` : ""}</p>
      </div>
      <div className="px-5 py-4"><p className="text-sm text-fg-subtle">Agent-hours</p><p className="tnum mt-1 text-xl font-semibold text-fg">{hoursNum(t.activeHours)}</p><p className="text-xs text-fg-subtle">Active work only</p></div>
      <div className="px-5 py-4"><p className="text-sm text-fg-subtle">Model cost</p><p className="tnum mt-1 text-xl font-semibold text-fg">{kes(t.tokenCostKes)}</p><p className="tnum text-xs text-fg-subtle">{usd(t.tokenCostUsd)} for {compact(t.inputTokens + t.outputTokens)} tokens</p></div>
      <div className="px-5 py-4"><p className="text-sm text-fg-subtle">Margin</p><p className="tnum mt-1 text-xl font-semibold text-fg">{kes(t.marginKes)}</p><p className="tnum text-xs text-fg-subtle">{pct(margin)} of the charge</p></div>
      <div className="col-span-2 px-5 py-4 lg:col-span-1">
        <p className="text-sm text-fg-subtle">Against doing it with staff</p>
        <p className="tnum mt-1 text-xl font-semibold text-success">{kes(t.savingsKes)} saved</p>
        <div className="mt-2 flex h-1.5 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--chart-2)_22%,transparent)]" aria-hidden><span className="h-full rounded-full bg-accent" style={{ width: `${Math.max(2, (1 - cheaper) * 100)}%` }} /></div>
        <p className="tnum mt-1.5 text-xs text-fg-subtle">{hoursNum(t.hoursSaved)} staff hours saved; staff would cost {kes(t.humanEquivalentKes)}</p>
      </div>
    </Card>
  );
}

function Breakdown({ lines, kind, total }: { lines: SpendLine[]; kind: "hire" | "division" | "workflow"; total: number }) {
  const sorted = [...lines].sort((a, b) => b.chargeKes - a.chargeKes);
  const href = (l: SpendLine) => (kind === "hire" ? `/team/${l.id}` : kind === "division" ? `/divisions/${l.id}` : `/workflows/${l.id}`);
  if (!sorted.length) return <EmptyState compact title="Nothing billed here in this period" description={kind === "workflow" ? "Workflow LLM steps appear here once a published workflow runs." : "Assign work to see it billed."} />;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[760px] text-sm">
        <thead><tr className="border-b border-border text-left text-xs text-fg-subtle">
          <th className="px-4 py-2.5 font-medium">{kind === "hire" ? "Agent" : kind === "division" ? "Division" : "Workflow"}</th>
          <th className="px-3 py-2.5 text-right font-medium">Runs</th><th className="px-3 py-2.5 text-right font-medium">Hours</th>
          <th className="px-3 py-2.5 text-right font-medium">Model cost</th><th className="px-3 py-2.5 text-right font-medium">Staff equivalent</th>
          <th className="w-[220px] px-4 py-2.5 text-right font-medium">Charged</th>
        </tr></thead>
        <tbody className="divide-y divide-border-subtle">
          {sorted.map((l) => (
            <Fragment key={l.id}>
            <tr className="relative hover:bg-surface-2/60">
              <td className="px-4 py-2.5"><Link href={href(l)} className="font-medium text-fg after:absolute after:inset-0">{l.name}</Link></td>
              <td className="tnum px-3 py-2.5 text-right text-fg-muted">{num(l.runs)}</td>
              <td className="tnum px-3 py-2.5 text-right text-fg-muted">{hoursNum(l.hours)}</td>
              <td className="tnum px-3 py-2.5 text-right text-fg-muted">{kes(l.costKes)}</td>
              <td className="tnum px-3 py-2.5 text-right text-fg-muted">{kes(l.humanEquivalentKes)}</td>
              <td className="px-4 py-2.5">
                <div className="flex items-center justify-end gap-3">
                  <span className="hidden h-1.5 w-20 overflow-hidden rounded-full bg-surface-3 sm:block" aria-hidden><span className="block h-full rounded-full bg-accent" style={{ width: `${total ? (l.chargeKes / total) * 100 : 0}%` }} /></span>
                  <span className="tnum font-medium text-fg">{kes(l.chargeKes)}</span>
                </div>
              </td>
            </tr>
            {kind === "division" && l.members && l.members.length > 0 && (
              <tr data-testid={`members-${l.id}`}>
                <td colSpan={6} className="bg-surface-2/40 px-4 pb-3 pt-1">
                  <p className="mb-1 text-xs text-fg-subtle">Each agent is billed for its own minutes at its own rate.</p>
                  <ul className="divide-y divide-border-subtle text-xs">
                    {l.members.map((m) => (
                      <li key={m.hireId} className="flex items-center justify-between gap-3 py-1.5">
                        <span className="min-w-0 truncate font-medium text-fg-muted">{m.displayName}</span>
                        <span className="tnum flex shrink-0 items-center gap-4 text-fg-subtle"><span>{num(m.activeMinutes)} min</span><span>{kes(m.hourlyRateKes)}/h</span><span className="w-24 text-right font-medium text-fg">{kes(m.chargeKes)}</span></span>
                      </li>
                    ))}
                  </ul>
                </td>
              </tr>
            )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function monthOptions() {
  const now = new Date();
  return { max: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}` };
}
function GenerateInvoiceDialog({ open, onOpenChange, existing, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; existing: Invoice[]; onDone: (i: Invoice) => void }) {
  const qc = useQueryClient();
  const { max } = monthOptions();
  const [month, setMonth] = useState(max);
  const valid = /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && month <= max;
  const clash = existing.find((i) => i.periodStart.slice(0, 7) === month);
  const issued = clash && clash.status !== "draft";
  const gen = useMutation({
    mutationFn: () => api.billing.generateInvoice(month),
    onSuccess: (inv) => { toast.success(`${inv.label ?? inv.number} invoice ready`, { description: `Draft total ${kes(inv.totalKes)}` }); void qc.invalidateQueries({ queryKey: qk.invoices }); onDone(inv); onOpenChange(false); },
    onError: (e: Error) => toast.error("Couldn't generate the invoice", { description: e.message }),
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm" title="Generate invoice" description="Builds a draft from metered usage for one calendar month: one line per agent, plus workflow model usage."
        footer={<><Button onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" disabled={!valid || !!issued} loading={gen.isPending} onClick={() => gen.mutate()}>{clash && !issued ? "Regenerate draft" : "Generate invoice"}</Button></>}>
        <Field label="Month" error={!valid ? "Choose this month or an earlier one" : issued ? "That month is already issued and can't be regenerated." : undefined}
          help={clash && !issued ? "A draft exists for this month. Regenerating replaces its lines with current usage." : "Times are in UTC, so the month runs from the 1st 00:00 UTC."}>
          <Input type="month" max={max} value={month} onChange={(e) => setMonth(e.target.value)} className="tnum" />
        </Field>
      </DialogContent>
    </Dialog>
  );
}

const INVOICE_TONE = { draft: "neutral", issued: "accent", paid: "success" } as const;
function Invoices() {
  const invoices = useQuery({ queryKey: qk.invoices, queryFn: api.billing.invoices });
  const [open, setOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const list = invoices.data ?? [];
  const shown = list.find((i) => i.id === openId) ?? null;
  return (
    <Card>
      <CardHeader title="Invoices" description="Monthly statements of agent-hours and usage" actions={<Can permission="org.manage"><Button size="sm" onClick={() => setOpen(true)}><Plus />Generate invoice</Button></Can>} />
      {invoices.error ? <ErrorState error={invoices.error} onRetry={() => invoices.refetch()} /> : invoices.isLoading ? <div className="space-y-2 px-4 pb-4"><Skeleton className="h-10" /><Skeleton className="h-10" /></div> : list.length === 0 ? (
        <EmptyState compact icon={<Receipt />} title="No invoices yet" description="Generate one for any month with usage." />
      ) : (
        <ul className="divide-y divide-border-subtle border-t border-border">
          {list.map((i) => (
            <li key={i.id}>
              <button type="button" onClick={() => setOpenId(openId === i.id ? null : i.id)} aria-expanded={openId === i.id} className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-surface-2/60">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-surface-2 text-fg-subtle"><FileText className="size-4" /></span>
                <span className="min-w-0 flex-1"><span className="block text-sm font-medium text-fg">{i.label ?? i.number}</span><span className="block text-xs text-fg-subtle">{i.number} · {dateShort(i.periodStart)} to {dateShort(new Date(Date.parse(i.periodEnd) - 1).toISOString())}</span></span>
                <Badge tone={INVOICE_TONE[i.status]}>{i.status === "draft" ? "Draft" : i.status === "issued" ? "Issued" : "Paid"}</Badge>
                <span className="tnum w-28 text-right text-sm font-medium text-fg">{kes(i.totalKes)}</span>
              </button>
              {shown?.id === i.id && (
                <div className="border-t border-border-subtle bg-surface-2/40 px-4 py-3">
                  {i.lines.length === 0 ? <p className="text-sm text-fg-subtle">No billable usage in this period.</p> : (
                    <table className="w-full text-sm">
                      <thead><tr className="text-left text-xs text-fg-subtle"><th className="py-1.5 font-medium">Line</th><th className="py-1.5 text-right font-medium">Quantity</th><th className="py-1.5 text-right font-medium">Rate</th><th className="py-1.5 text-right font-medium">Amount</th></tr></thead>
                      <tbody className="divide-y divide-border-subtle">
                        {i.lines.map((l, n) => <tr key={n}><td className="py-1.5 text-fg-muted">{l.description}</td><td className="tnum py-1.5 text-right text-fg-muted">{l.unit === "usage" ? "–" : `${hoursNum(l.quantity)} h`}</td><td className="tnum py-1.5 text-right text-fg-muted">{l.unit === "usage" ? "–" : kes(l.unitKes)}</td><td className="tnum py-1.5 text-right font-medium text-fg">{kes(l.amountKes, { decimals: true })}</td></tr>)}
                      </tbody>
                    </table>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <GenerateInvoiceDialog open={open} onOpenChange={setOpen} existing={list} onDone={(inv) => setOpenId(inv.id)} />
    </Card>
  );
}

export default function BillingPage() {
  const me = useMe();
  const canView = useCan("billing.view");
  const [range, setRange] = useState<Range>("30");
  const r = useMemo(() => rangeOf(range), [range]);
  const summary = useQuery({ queryKey: qk.billing(range), queryFn: () => api.billing.summary(r.from, r.to), enabled: canView, placeholderData: (p) => p });
  const s = summary.data;
  if (!canView) return <Page><PageHeader title="Billing" /><Card><EmptyState icon={<Receipt />} title="Billing isn&apos;t available for your role" description="Spend, invoices and savings are visible to owners and admins. Your usage is on the Home page and in Runs." action={<Button asChild size="sm"><Link href="/">Go to Home</Link></Button>} /></Card></Page>;
  return (
    <Page>
      <PageHeader title="Billing" description={<>You pay for agents&apos; active hours at their hourly rate{me.org.markupPct ? `, plus your ${me.org.markupPct}% service markup` : ""}. Time spent waiting for approval is never billed.</>}
        actions={<Segmented label="Period" value={range} onChange={setRange} options={[{ value: "7", label: "7 days" }, { value: "30", label: "30 days" }, { value: "90", label: "90 days" }]} />} />
      {summary.error ? <Card><ErrorState error={summary.error} onRetry={() => summary.refetch()} /></Card> : !s ? (
        <div className="space-y-6"><Skeleton className="h-[112px] rounded-lg" /><Skeleton className="h-[320px] rounded-lg" /></div>
      ) : (
        <div className={cn("space-y-6", summary.isFetching && "opacity-80 transition-opacity")}>
          <Totals s={s} />
          <Card>
            <CardHeader title="Daily spend" description={`${dateShort(s.from)} to ${dateShort(s.to)}, against what the same work would cost with staff`} />
            <div className="px-4 pb-4">
              {s.totals.chargeKes > 0 ? <TwoSeriesChart ariaLabel="Daily charge compared with staff-equivalent cost" names={["Charged", "Staff equivalent"]} data={s.daily.map((p) => ({ date: p.date, a: p.chargeKes, b: p.humanEquivalentKes }))} />
                : <EmptyState compact title="No spend in this period" description="Charges appear as soon as agents do billable work." />}
              {s.assumptions && <p className="mt-2 text-xs text-fg-subtle">Staff equivalent assumes a person takes {s.assumptions.humanEffortMultiplier}× an agent&apos;s active time at {kes(s.assumptions.humanHourlyRateKes)} an hour. Model cost converted at {s.assumptions.usdKesRate} KES/USD.</p>}
            </div>
          </Card>
          <Card>
            <Tabs defaultValue="hire">
              <div className="flex items-center justify-between gap-4 px-4 pt-2"><TabsList className="border-b-0">
                <TabsTrigger value="hire"><Bot />By agent <span className="tnum text-xs text-fg-subtle">{s.byHire.length}</span></TabsTrigger>
                <TabsTrigger value="division"><Network />By division <span className="tnum text-xs text-fg-subtle">{s.byDivision.length}</span></TabsTrigger>
                <TabsTrigger value="workflow"><WorkflowIcon />By workflow <span className="tnum text-xs text-fg-subtle">{s.byWorkflow.length}</span></TabsTrigger>
              </TabsList></div>
              <div className="border-t border-border">
                <TabsContent value="hire"><Breakdown lines={s.byHire} kind="hire" total={s.totals.chargeKes} /></TabsContent>
                <TabsContent value="division"><Breakdown lines={s.byDivision} kind="division" total={s.totals.chargeKes} /></TabsContent>
                <TabsContent value="workflow"><Breakdown lines={s.byWorkflow} kind="workflow" total={s.totals.chargeKes} /></TabsContent>
              </div>
            </Tabs>
          </Card>
          <Invoices />
        </div>
      )}
    </Page>
  );
}
