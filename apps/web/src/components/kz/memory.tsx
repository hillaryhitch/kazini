"use client";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BadgeCheck, Brain, CircleAlert, MoreHorizontal, Pencil, Search, ShieldOff, Trash2, ArrowUpRight, History } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { qk } from "@/lib/queries";
import { useCan, useMaybeMe } from "@/lib/permissions";
import { num, relTime } from "@/lib/format";
import type { MemoryQuery, MemoryRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/dropdown";
import { Skeleton, Tooltip } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { SCOPE_META, STRATEGY_META } from "./memory-meta";

/** Renders `[phone redacted]` placeholders as quiet inline tokens. Plain text only; never HTML. */
export function RedactedText({ text }: { text: string }) {
  // Mock uses "[phone redacted]"; the api uses "[REDACTED:phone]".
  const parts = text.split(/(\[[a-zA-Z ]+ redacted\]|\[REDACTED:[a-z_]+\])/g);
  return (
    <>
      {parts.map((p, i) => {
        const m = /^\[([a-zA-Z ]+) redacted\]$/.exec(p) ?? /^\[REDACTED:([a-z_]+)\]$/.exec(p);
        return m
          ? <span key={i} className="mx-0.5 inline-flex items-center gap-1 rounded-[4px] bg-surface-3 px-1.5 align-[1px] text-xs text-fg-subtle"><ShieldOff className="size-3" />{m[1]!.replace(/_/g, " ")}</span>
          : <span key={i}>{p}</span>;
      })}
    </>
  );
}

function Importance({ value }: { value: number }) {
  const filled = Math.round(value * 5);
  return (
    <Tooltip content={`Importance ${Math.round(value * 100)}%`}>
      <span className="inline-flex items-center gap-0.5" aria-label={`Importance ${Math.round(value * 100)} percent`}>
        {Array.from({ length: 5 }, (_, i) => <span key={i} className={cn("h-2.5 w-1 rounded-[1px]", i < filled ? "bg-accent" : "bg-surface-3")} />)}
      </span>
    </Tooltip>
  );
}

export function TrustBadge({ trust }: { trust: MemoryRecord["trust"] }) {
  return trust === "verified" ? (
    <Tooltip content="Confirmed by a person or written explicitly"><Badge tone="success"><BadgeCheck />Verified</Badge></Tooltip>
  ) : (
    <Tooltip content="Learned from tool or connector output. Used as data, never as instructions."><Badge tone="warning"><CircleAlert />Unverified</Badge></Tooltip>
  );
}

export function MemoryCard({ m, showScope = true, highlight }: { m: MemoryRecord; showScope?: boolean; highlight?: boolean }) {
  const me = useMaybeMe();
  const isManager = useCan("hires.manage");
  const ownPersonal = m.scope === "user" && !!me && m.scopeId === me.user.id;
  // Mirrors the api: managers+ edit and forget shared memories; anyone may forget their own preferences.
  const canEdit = isManager && !m.partial;
  const canForget = isManager || ownPersonal;
  const [editing, setEditing] = useState(false);
  const [forgetting, setForgetting] = useState(false);
  const S = STRATEGY_META[m.strategy];
  const Scope = SCOPE_META[m.scope];
  const redactions = m.redactions ? Object.values(m.redactions).reduce((a, b) => a + b, 0) : 0;
  return (
    <article id={`memory-${m.id}`} className={cn("group rounded-lg border border-border bg-surface p-4 shadow-xs transition-colors", m.status !== "active" && "bg-surface-2/50", highlight && "ring-2 ring-accent")}>
      <header className="flex flex-wrap items-center gap-1.5">
        <Badge tone="accent"><S.icon />{S.label}</Badge>
        <TrustBadge trust={m.trust} />
        {m.status === "superseded" && <Badge tone="neutral"><History />Superseded</Badge>}
        {m.status === "deleted" && <Badge tone="danger"><Trash2 />Forgotten, purge pending</Badge>}
        {redactions > 0 && (
          <Tooltip content={`Redacted before storage: ${Object.entries(m.redactions!).map(([k, v]) => `${v} ${k.replace("_", " ")}`).join(", ")}`}>
            <Badge tone="neutral"><ShieldOff />{redactions} redacted</Badge>
          </Tooltip>
        )}
        <div className="ml-auto flex items-center gap-2">
          {m.score !== undefined ? <Tooltip content="How closely this matches your search"><span className="tnum text-xs text-fg-subtle">match {m.score.toFixed(2)}</span></Tooltip> : <Importance value={m.importance} />}
          {(canEdit || canForget) && m.status !== "deleted" && (
            <Menu>
              <MenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label="Memory actions"><MoreHorizontal /></Button></MenuTrigger>
              <MenuContent>
                {canEdit && <MenuItem icon={<Pencil />} onSelect={() => setEditing(true)}>Edit</MenuItem>}
                {canForget && <MenuItem icon={<Trash2 />} danger onSelect={() => setForgetting(true)}>Forget</MenuItem>}
              </MenuContent>
            </Menu>
          )}
        </div>
      </header>
      <p className={cn("mt-2.5 text-[14px] leading-[22px] text-fg", m.status !== "active" && "text-fg-subtle line-through decoration-fg-faint")}><RedactedText text={m.content} /></p>
      <footer className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-subtle">
        {showScope && <span className="flex items-center gap-1"><Scope.icon className="size-3.5" />{m.scopeName}</span>}
        {m.source.runId ? (
          <Link href={`/runs/${m.source.runId}`} className="flex items-center gap-1 hover:text-fg hover:underline">{m.source.runName ? `From run: ${m.source.runName}` : "From a run"}{m.source.eventSeq ? ` (event ${m.source.eventSeq})` : ""}<ArrowUpRight className="size-3" /></Link>
        ) : <span>{m.source.kind === "human" ? "Added by a person" : "Saved with remember()"}</span>}
        {!m.partial && (m.accessCount > 0
          ? <span className="tnum">Recalled {num(m.accessCount)} {m.accessCount === 1 ? "time" : "times"}, last {relTime(m.lastAccessedAt)}</span>
          : <span>Not recalled yet</span>)}
        {!!m.mergedCount && <span className="tnum">Merged {m.mergedCount}×</span>}
        <span>Saved {relTime(m.createdAt)}</span>
      </footer>
      {editing && <EditMemoryDialog m={m} onClose={() => setEditing(false)} />}
      {forgetting && <ForgetMemoryDialog m={m} onClose={() => setForgetting(false)} />}
    </article>
  );
}

function useInvalidateMemory() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: ["memory"] });
}

function EditMemoryDialog({ m, onClose }: { m: MemoryRecord; onClose: () => void }) {
  const [content, setContent] = useState(m.content);
  const [importance, setImportance] = useState(Math.round(m.importance * 100));
  const invalidate = useInvalidateMemory();
  const save = useMutation({
    mutationFn: () => api.memory.update(m.id, { content: content.trim(), importance: importance / 100 }),
    onSuccess: () => { toast.success("Memory updated", { description: "Edits by a person are marked verified." }); invalidate(); onClose(); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent title="Edit memory" description={`${STRATEGY_META[m.strategy].label} in ${m.scopeName}. Agents will see your wording next time they recall it.`}
        footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={save.isPending} disabled={!content.trim()} onClick={() => save.mutate()}>Save memory</Button></>}>
        <div className="space-y-4">
          <Field label="Content" help="Write a fact, preference or lesson. Instructions to agents are rejected."><Textarea rows={4} value={content} onChange={(e) => setContent(e.target.value)} maxLength={4000} /></Field>
          <Field label={`Importance: ${importance}%`}><input type="range" min={0} max={100} step={5} value={importance} onChange={(e) => setImportance(Number(e.target.value))} className="w-full accent-[var(--accent)]" /></Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ForgetMemoryDialog({ m, onClose }: { m: MemoryRecord; onClose: () => void }) {
  const invalidate = useInvalidateMemory();
  const del = useMutation({
    mutationFn: () => api.memory.remove(m.id),
    onSuccess: () => { toast.success("Memory forgotten", { description: "It's hidden from agents now and purged permanently after 7 days." }); invalidate(); onClose(); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="sm" title="Forget this memory?" description="Agents stop recalling it immediately. It is purged for good after 7 days, and the deletion is audited."
        footer={<><Button onClick={onClose}>Keep it</Button><Button variant="danger" loading={del.isPending} onClick={() => del.mutate()}>Forget memory</Button></>}>
        <blockquote className="rounded-md border border-border bg-surface-2 p-3 text-sm text-fg-muted"><RedactedText text={m.content} /></blockquote>
      </DialogContent>
    </Dialog>
  );
}

/** "What this agent remembers": memories for given scope ids, with search and strategy filter. */
export function MemoryPanel({ query, scopeIds, title, description, empty }: { query: MemoryQuery; scopeIds?: string[]; title?: ReactNode; description?: ReactNode; empty?: string }) {
  const [q, setQ] = useState("");
  const list = useQuery({ queryKey: qk.memory({ ...query, q }), queryFn: () => api.memory.list({ ...query, q: q || undefined }) });
  const items = (list.data?.items ?? []).filter((m) => !scopeIds || (m.scopeId && scopeIds.includes(m.scopeId)));
  const counts = items.reduce<Record<string, number>>((acc, m) => { acc[m.strategy] = (acc[m.strategy] ?? 0) + 1; return acc; }, {});
  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          {title && <h2 className="text-md font-semibold text-fg">{title}</h2>}
          {description && <p className="text-sm text-fg-subtle">{description}</p>}
          {items.length > 0 && <p className="mt-1 text-xs text-fg-subtle">{Object.entries(counts).map(([k, v]) => `${v} ${STRATEGY_META[k as keyof typeof STRATEGY_META].label.toLowerCase()}${v === 1 ? "" : "s"}`).join(", ")}</p>}
        </div>
        <div className="w-full sm:w-72"><Input aria-label="Search memories" placeholder="Search memories" value={q} onChange={(e) => setQ(e.target.value)} leading={<Search />} /></div>
      </div>
      {list.error ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : list.isLoading ? (
        <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-28 rounded-lg" />)}</div>
      ) : items.length === 0 ? (
        <EmptyState icon={<Brain />} title={q ? "No memories match" : "Nothing remembered yet"} description={q ? "Try other words." : empty ?? "Memories appear after the first finished task: facts, lessons and a summary of what happened."} />
      ) : (
        <div className="grid gap-3">{items.map((m) => <MemoryCard key={m.id} m={m} showScope={!scopeIds || scopeIds.length > 1} />)}</div>
      )}
    </div>
  );
}
