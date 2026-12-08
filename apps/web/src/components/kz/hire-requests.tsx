"use client";
/**
 * Hire requests (ARCHITECTURE §17): the "Request this agent" form for non-admins, the requester's
 * "My requests" list, and the admin decision panel (Approvals → Requests).
 */
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { CalendarClock, Check, ClipboardList, Clock, Network, Send, X } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api";
import { qk, LIVE_MS } from "@/lib/queries";
import { dateShort, dateTime, relTime } from "@/lib/format";
import type { HireRequest, HireRequestStatusT } from "@/lib/types";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Segmented, Skeleton } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { AgentPortrait, UserAvatar } from "./portrait";
import { cn } from "@/lib/utils";

export const REQUEST_STATUS: Record<HireRequestStatusT, { label: string; tone: BadgeTone }> = {
  pending: { label: "Pending", tone: "warning" },
  approved: { label: "Approved", tone: "success" },
  declined: { label: "Declined", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};
export function RequestStatusBadge({ status }: { status: HireRequestStatusT }) {
  const s = REQUEST_STATUS[status];
  return <Badge tone={s.tone} dot>{s.label}</Badge>;
}

const invalidate = (qc: ReturnType<typeof useQueryClient>) => {
  void qc.invalidateQueries({ queryKey: ["hire-requests"] });
  void qc.invalidateQueries({ queryKey: qk.dashboard });
};

// ---------------------------------------------------------------- request form
export function RequestAgentDialog({ open, onOpenChange, target }: {
  open: boolean; onOpenChange: (o: boolean) => void;
  target: { templateId?: string; divisionTemplateId?: string; name: string; title?: string };
}) {
  const qc = useQueryClient();
  const router = useRouter();
  const [reason, setReason] = useState("");
  const [hours, setHours] = useState("20");
  const [neededBy, setNeededBy] = useState("");
  const [errors, setErrors] = useState<{ reason?: string; hours?: string; neededBy?: string }>({});
  const today = new Date().toISOString().slice(0, 10);
  const create = useMutation({
    mutationFn: () => api.hireRequests.create({
      ...(target.templateId ? { templateId: target.templateId } : { divisionTemplateId: target.divisionTemplateId }),
      reason: reason.trim(), hoursPerMonth: Number(hours), ...(neededBy ? { neededBy } : {}),
    }),
    onSuccess: () => {
      invalidate(qc);
      onOpenChange(false);
      setReason(""); setNeededBy("");
      toast.success("Request sent", { description: "An admin will review it. Track it in My requests.", action: { label: "View", onClick: () => router.push("/requests") } });
    },
    onError: (e: Error) => toast.error(e instanceof ApiError ? e.message : "Couldn't send the request"),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const errs: typeof errors = {};
    if (reason.trim().length < 10) errs.reason = "Tell an admin what the agent will do (at least 10 characters)";
    const h = Number(hours);
    if (!Number.isInteger(h) || h < 1 || h > 744) errs.hours = "Between 1 and 744 hours a month";
    if (neededBy && neededBy < today) errs.neededBy = "Pick today or a later date";
    setErrors(errs);
    if (!Object.keys(errs).length) create.mutate();
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={`Request ${target.name}`} description={<>Hiring is done by admins. Say what you need {target.title ? <>a {target.title}</> : "this team"} for and an admin will approve or decline.</>}
        footer={<><Button onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" type="submit" form="request-agent" loading={create.isPending}><Send />Send request</Button></>}>
        <form id="request-agent" onSubmit={submit} noValidate className="space-y-4">
          <Field label="What will the agent do?" error={errors.reason} help="The work, who it's for and why now. Admins see this when deciding.">
            <Textarea rows={4} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Weekly churn analysis for the Coast region; the current report takes our team two days." maxLength={2000} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Hours per month" error={errors.hours} help="Active agent time you expect to use">
              <Input type="number" inputMode="numeric" min={1} max={744} step={1} value={hours} onChange={(e) => setHours(e.target.value)} />
            </Field>
            <Field label="Needed by" optional error={errors.neededBy}>
              <Input type="date" min={today} value={neededBy} onChange={(e) => setNeededBy(e.target.value)} />
            </Field>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- list + detail
function RequestTarget({ r, size = 32 }: { r: HireRequest; size?: number }) {
  if (r.template) return <AgentPortrait seed={r.template.id} category={r.template.category} size={size} name={r.template.name} />;
  return <span className="flex shrink-0 items-center justify-center rounded-lg border border-border bg-surface-2 text-accent-text" style={{ width: size, height: size }}><Network className="size-4" /></span>;
}
const targetName = (r: HireRequest) => r.template?.name ?? r.divisionTemplate?.name ?? "Removed template";
const targetSub = (r: HireRequest) => r.template?.title ?? (r.divisionTemplate ? `Division · ${r.divisionTemplate.roles} roles` : "");

function Detail({ r, mode }: { r: HireRequest; mode: "admin" | "mine" }) {
  const qc = useQueryClient();
  const [note, setNote] = useState("");
  const [noteErr, setNoteErr] = useState<string | null>(null);
  const approve = useMutation({
    mutationFn: () => api.hireRequests.approve(r.id, note.trim() || undefined),
    onSuccess: (res) => { invalidate(qc); void qc.invalidateQueries({ queryKey: qk.hires }); void qc.invalidateQueries({ queryKey: qk.divisions }); setNote(""); toast.success(`${targetName(r)} hired`, { description: `${r.hoursPerMonth} hours a month for ${r.requestedBy?.name ?? "the requester"}.` }); void res; },
    onError: (e: Error) => toast.error(e.message),
  });
  const decline = useMutation({
    mutationFn: () => api.hireRequests.decline(r.id, note.trim()),
    onSuccess: () => { invalidate(qc); setNote(""); toast("Request declined", { description: "The requester sees your note." }); },
    onError: (e: Error) => toast.error(e.message),
  });
  const cancel = useMutation({
    mutationFn: () => api.hireRequests.cancel(r.id),
    onSuccess: () => { invalidate(qc); toast("Request cancelled"); },
    onError: (e: Error) => toast.error(e.message),
  });
  const onDecline = () => {
    if (note.trim().length < 3) { setNoteErr("Add a note so the requester knows why"); return; }
    setNoteErr(null);
    decline.mutate();
  };
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-start gap-3.5 border-b border-border p-5">
        <RequestTarget r={r} size={44} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2"><h2 className="text-lg font-semibold text-fg">{targetName(r)}</h2><RequestStatusBadge status={r.status} /></div>
          <p className="text-sm text-fg-subtle">{targetSub(r)}</p>
        </div>
        {r.templateId && <Button asChild variant="ghost" size="sm"><Link href={`/hire/${r.templateId}`}>View CV</Link></Button>}
      </div>
      <div className="flex-1 space-y-5 p-5">
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          <div><dt className="text-xs text-fg-subtle">Hours per month</dt><dd className="tnum mt-0.5 flex items-center gap-1.5 text-md font-semibold text-fg"><Clock className="size-3.5 text-fg-subtle" />{r.hoursPerMonth} h</dd></div>
          <div><dt className="text-xs text-fg-subtle">Needed by</dt><dd className="mt-0.5 flex items-center gap-1.5 text-md font-semibold text-fg"><CalendarClock className="size-3.5 text-fg-subtle" />{r.neededBy ? dateShort(r.neededBy) : "No date"}</dd></div>
          <div><dt className="text-xs text-fg-subtle">Requested</dt><dd className="mt-0.5 text-sm text-fg">{dateTime(r.createdAt)}</dd></div>
        </dl>
        <div>
          <p className="text-xs text-fg-subtle">Why it&apos;s needed</p>
          <div className="mt-1.5 flex gap-3">
            {r.requestedBy && <UserAvatar name={r.requestedBy.name} />}
            <div className="min-w-0 rounded-lg bg-surface-2 px-3.5 py-2.5">
              {r.requestedBy && <p className="text-xs font-medium text-fg">{r.requestedBy.name}</p>}
              <p className="whitespace-pre-wrap text-sm text-fg-muted">{r.reason}</p>
            </div>
          </div>
        </div>
        {r.status !== "pending" && (
          <div className="flex items-start gap-3 rounded-lg border border-border p-3.5">
            {r.decidedBy && <UserAvatar name={r.decidedBy.name} />}
            <div className="text-sm">
              <p className="text-fg"><b className="font-medium">{REQUEST_STATUS[r.status].label}</b>{r.decidedBy && <> by {r.decidedBy.name}</>}{r.decidedAt && <span className="text-fg-subtle"> · {relTime(r.decidedAt)}</span>}</p>
              {r.decisionNote && <p className="mt-1 text-fg-muted">&ldquo;{r.decisionNote}&rdquo;</p>}
              {r.status === "approved" && r.hireId && <Link href={`/team/${r.hireId}`} className="mt-2 inline-block font-medium text-accent-text hover:underline underline-offset-4">Open in My team</Link>}
              {r.status === "approved" && r.divisionId && <Link href={`/divisions/${r.divisionId}`} className="mt-2 inline-block font-medium text-accent-text hover:underline underline-offset-4">Open the division</Link>}
            </div>
          </div>
        )}
      </div>
      {r.status === "pending" && mode === "admin" && (
        <div className="border-t border-border bg-surface-2/40 p-4">
          <Field label="Decision note" help="Shown to the requester. Required when you decline." error={noteErr ?? undefined}>
            <Textarea rows={2} value={note} onChange={(e) => { setNote(e.target.value); if (noteErr) setNoteErr(null); }} placeholder="e.g. Approved for Q1; review usage in March." />
          </Field>
          <div className="mt-3 flex items-center justify-end gap-2">
            <Button variant="secondary" loading={decline.isPending} onClick={onDecline}><X />Decline</Button>
            <Button variant="primary" loading={approve.isPending} onClick={() => approve.mutate()}><Check />Approve and hire</Button>
          </div>
        </div>
      )}
      {r.status === "pending" && mode === "mine" && (
        <div className="flex items-center justify-between gap-3 border-t border-border p-4">
          <p className="text-sm text-fg-subtle">Waiting for an admin to decide.</p>
          <Button variant="secondary" loading={cancel.isPending} onClick={() => cancel.mutate()}>Cancel request</Button>
        </div>
      )}
    </div>
  );
}

export function HireRequestsPanel({ mode }: { mode: "admin" | "mine" }) {
  const [view, setView] = useState<"pending" | "decided">("pending");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const list = useQuery({ queryKey: qk.hireRequests({ mine: mode === "mine" }), queryFn: () => api.hireRequests.list({ mine: mode === "mine" }), refetchInterval: LIVE_MS * 2 });
  const all = list.data ?? [];
  const items = all.filter((r) => (view === "pending" ? r.status === "pending" : r.status !== "pending"));
  const selected = items.find((r) => r.id === selectedId) ?? items[0];
  const pending = all.filter((r) => r.status === "pending").length;
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-fg-subtle">{mode === "admin" ? "People asking for an agent or a division. Approving hires it with the requested hours as its monthly budget." : "Agents you've asked an admin to hire."}</p>
        <Segmented label="Show" value={view} onChange={setView} options={[{ value: "pending", label: <>Pending <span className="tnum ml-1 text-fg-subtle">{pending}</span></> }, { value: "decided", label: "Decided" }]} />
      </div>
      {list.error ? <Card><ErrorState error={list.error} onRetry={() => list.refetch()} /></Card> : list.isLoading ? <Skeleton className="h-[480px] rounded-lg" /> : items.length === 0 ? (
        <Card><EmptyState icon={<ClipboardList />} title={view === "pending" ? (mode === "admin" ? "No requests waiting" : "No pending requests") : "Nothing decided yet"}
          description={mode === "mine" && view === "pending" ? "Find an agent in the catalogue and choose “Request this agent”." : undefined}
          action={mode === "mine" && view === "pending" ? <Button asChild size="sm"><Link href="/hire">Browse the catalogue</Link></Button> : undefined} /></Card>
      ) : (
        <Card className="grid min-h-[480px] overflow-hidden md:grid-cols-[340px_minmax(0,1fr)]">
          <ul className="divide-y divide-border-subtle border-b border-border md:border-r md:border-b-0" aria-label="Hire requests">
            {items.map((r) => (
              <li key={r.id}>
                <button type="button" onClick={() => setSelectedId(r.id)} aria-current={selected?.id === r.id}
                  className={cn("flex w-full gap-3 px-4 py-3.5 text-left transition-colors hover:bg-surface-2/60", selected?.id === r.id && "bg-accent-soft/50 shadow-[inset_2px_0_0_var(--accent)]")}>
                  <RequestTarget r={r} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-2"><span className="truncate text-sm font-medium text-fg">{targetName(r)}</span><span className="shrink-0 text-xs text-fg-subtle">{relTime(r.createdAt)}</span></span>
                    <span className="block truncate text-sm text-fg-muted">{mode === "admin" ? `${r.requestedBy?.name ?? "Someone"} · ${r.hoursPerMonth} h/month` : `${r.hoursPerMonth} h/month · ${targetSub(r)}`}</span>
                    <span className="mt-1.5 flex items-center gap-2"><RequestStatusBadge status={r.status} />{r.neededBy && <span className="text-xs text-fg-subtle">by {dateShort(r.neededBy)}</span>}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <div className="min-w-0">{selected && <Detail key={selected.id} r={selected} mode={mode} />}</div>
        </Card>
      )}
    </div>
  );
}
