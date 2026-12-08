"use client";
import Link from "next/link";
import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, Hand, Plus, Webhook, Workflow as WorkflowIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { qk } from "@/lib/queries";
import { Can, useCan } from "@/lib/permissions";
import { num, relTime } from "@/lib/format";
import type { Workflow } from "@/lib/types";
import { Page, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { RunStatusBadge } from "@/components/kz/status";
import { NODE_META } from "@/lib/nodes";

function triggerLabel(w: Workflow) {
  if (w.trigger?.type === "webhook") return { icon: Webhook, text: "Webhook" };
  if (w.trigger?.type === "schedule") return { icon: Clock, text: cronText(w.trigger.cron) };
  return { icon: Hand, text: "Manual" };
}
function cronText(c?: string) {
  if (c === "0 7 * * 1") return "Mondays 07:00";
  if (c === "0 7 * * 1-5") return "Weekdays 07:00";
  return c ? `Cron ${c}` : "Schedule";
}

function NewWorkflowDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const router = useRouter();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [touched, setTouched] = useState(false);
  const create = useMutation({
    mutationFn: () => api.workflows.create({ name: name.trim(), description: description.trim() }),
    onSuccess: (w) => { qc.invalidateQueries({ queryKey: qk.workflows }); router.push(`/workflows/${w.id}`); },
    onError: (e: Error) => toast.error(e.message),
  });
  const err = touched && !name.trim() ? "Name the workflow." : undefined;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="New workflow" description="You'll start with a manual trigger. Swap it for a schedule or webhook in the studio."
        footer={<><Button onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" loading={create.isPending} onClick={() => { setTouched(true); if (name.trim()) create.mutate(); }}>Create and open studio</Button></>}>
        <div className="space-y-4">
          <Field label="Name" error={err}><Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Daily agent float check" /></Field>
          <Field label="Description" optional><Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What it does and who relies on it" /></Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Mini({ w }: { w: Workflow }) {
  // A tiny glyph strip of the workflow's steps: shows its shape at a glance.
  return (
    <div className="flex items-center gap-1" aria-hidden>
      {w.graph.nodes.slice(0, 7).map((n) => { const I = NODE_META[n.type].icon; return <span key={n.id} className="flex size-6 items-center justify-center rounded-md border border-border bg-surface-2 text-fg-subtle"><I className="size-3.5" strokeWidth={1.75} /></span>; })}
      {w.graph.nodes.length > 7 && <span className="text-xs text-fg-subtle">+{w.graph.nodes.length - 7}</span>}
    </div>
  );
}

function List() {
  const params = useSearchParams();
  const canEdit = useCan("workflows.edit");
  const [open, setOpen] = useState(false);
  useEffect(() => { if (params.get("new") === "1" && canEdit) setOpen(true); }, [params, canEdit]);
  const wfs = useQuery({ queryKey: qk.workflows, queryFn: api.workflows.list });
  return (
    <Page>
      <PageHeader title="Workflows" description="Automations that combine your apps, hired agents, divisions and human approvals." actions={<Can permission="workflows.edit"><Button variant="primary" onClick={() => setOpen(true)}><Plus />New workflow</Button></Can>} />
      {wfs.error ? <ErrorState error={wfs.error} onRetry={() => wfs.refetch()} /> : wfs.isLoading ? <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-24 rounded-lg" />)}</div> : !wfs.data?.length ? (
        <Card><EmptyState icon={<WorkflowIcon />} title="No workflows yet" description="Start from a trigger, add apps and agents, and put a person in the loop where it matters." action={canEdit ? <Button variant="primary" size="sm" onClick={() => setOpen(true)}>New workflow</Button> : undefined} /></Card>
      ) : (
        <Card className="divide-y divide-border">
          {wfs.data.map((w) => { const t = triggerLabel(w); return (
            <Link key={w.id} href={`/workflows/${w.id}`} className="grid gap-3 px-5 py-4 transition-colors hover:bg-surface-2/60 md:grid-cols-[minmax(0,1fr)_auto_160px] md:items-center">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-md font-semibold text-fg">{w.name}</p>
                  {w.status === "active" ? <Badge tone="success" dot>Active</Badge> : w.status === "draft" ? <Badge tone="neutral">Draft</Badge> : <Badge tone="outline">Archived</Badge>}
                  <span className="text-xs text-fg-subtle">v{w.version}{w.publishedVersion && w.publishedVersion !== w.version ? `, live v${w.publishedVersion}` : ""}</span>
                </div>
                <p className="mt-0.5 line-clamp-1 text-sm text-fg-subtle">{w.description}</p>
                <div className="mt-2.5 flex items-center gap-3"><Mini w={w} /><span className="flex items-center gap-1.5 text-xs text-fg-subtle"><t.icon className="size-3.5" />{t.text}</span></div>
              </div>
              <div className="text-sm md:text-right"><p className="tnum text-fg">{num(w.runsThisMonth)}</p><p className="text-xs text-fg-subtle">runs this month</p></div>
              <div className="flex flex-col items-start gap-1 md:items-end">{w.lastRun ? <><RunStatusBadge status={w.lastRun.status} /><span className="text-xs text-fg-subtle">{relTime(w.lastRun.at)}</span></> : <span className="text-xs text-fg-subtle">Never run</span>}</div>
            </Link>
          ); })}
        </Card>
      )}
      <NewWorkflowDialog open={open} onOpenChange={setOpen} />
    </Page>
  );
}

export default function WorkflowsPage() {
  return <Suspense><List /></Suspense>;
}
