"use client";
import Link from "next/link";
import { useState } from "react";
import { Send, Star } from "lucide-react";
import { kes, num } from "@/lib/format";
import { useCan } from "@/lib/permissions";
import type { AgentTemplate } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { AgentPortrait } from "./portrait";
import { RequestAgentDialog } from "./hire-requests";

export function CandidateCard({ t }: { t: AgentTemplate }) {
  const stats = t.evalReport?.stats;
  const extra = t.skills.length - 4;
  const money = useCan("benefits.view");
  const canHire = useCan("hires.create");
  const canRequest = useCan("hires.request") && !canHire;
  const [requesting, setRequesting] = useState(false);
  return (
    <div className="group relative flex flex-col rounded-lg border border-border bg-surface p-4 shadow-xs transition-[border,box-shadow] hover:border-border-strong hover:shadow-md">
      <div className="flex items-start gap-3">
        <AgentPortrait seed={t.id} category={t.category} size={44} name={t.name} />
        <div className="min-w-0 flex-1">
          <Link href={`/hire/${t.id}`} className="block truncate text-md font-semibold text-fg after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none">{t.name}</Link>
          <p className="truncate text-sm text-fg-subtle">{t.title}</p>
        </div>
        {t.evalScore == null && t.kind === "imported" && (
          <div className="flex flex-col items-end gap-1"><Badge tone="info">Imported</Badge><span className="text-2xs text-fg-subtle">Evaluation pending</span></div>
        )}
        {t.evalScore != null && (
          <div className="flex flex-col items-end">
            <span className="tnum text-lg font-semibold leading-6 text-fg">{t.evalScore}</span>
            <span className="text-2xs text-fg-subtle">eval score</span>
          </div>
        )}
      </div>
      <p className="mt-3 line-clamp-2 text-sm text-fg-muted">{t.summary}</p>
      <ul className="mt-3 mb-4 flex flex-wrap gap-1.5" aria-label="Skills">
        {t.skills.slice(0, 4).map((s) => <li key={s} className="rounded-[5px] bg-surface-2 px-1.5 py-0.5 text-xs text-fg-muted">{s}</li>)}
        {extra > 0 && <li className="px-1 py-0.5 text-xs text-fg-subtle">+{extra} more</li>}
      </ul>
      <div className="mt-auto flex min-h-8 items-center justify-between gap-2 border-t border-border-subtle pt-3">
        {money ? <p className="tnum text-sm"><b className="font-semibold text-fg">{kes(t.hourlyRateKes)}</b><span className="text-fg-subtle"> / hour</span></p>
          : stats ? <p className="tnum flex items-center gap-1 text-xs text-fg-subtle"><Star className="size-3 fill-current text-warning" />{stats.avgRating.toFixed(1)} · {num(stats.jobsCompleted)} jobs</p> : <span />}
        {money && stats && <p className="tnum flex items-center gap-1 text-xs text-fg-subtle"><Star className="size-3 fill-current text-warning" />{stats.avgRating.toFixed(1)} · {num(stats.jobsCompleted)} jobs</p>}
        {canRequest && <Button size="sm" className="relative z-10" onClick={() => setRequesting(true)}><Send />Request this agent</Button>}
      </div>
      {canRequest && <RequestAgentDialog open={requesting} onOpenChange={setRequesting} target={{ templateId: t.id, name: t.name, title: t.title }} />}
    </div>
  );
}
