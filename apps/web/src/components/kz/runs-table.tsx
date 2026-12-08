"use client";
import Link from "next/link";
import { Bot, Network, Workflow, Activity } from "lucide-react";
import type { Run } from "@/lib/types";
import { duration, kes, relTime, usd } from "@/lib/format";
import { EmptyState } from "@/components/ui/states";
import { RunStatusBadge } from "./status";
import { useCan } from "@/lib/permissions";

export const KIND_ICON = { agent: Bot, division: Network, workflow: Workflow } as const;

export function RunsTable({ runs, hideRef }: { runs: Run[]; hideRef?: boolean }) {
  // Cost and charge columns are owner/admin only (benefits.view); the api omits them for others.
  const money = useCan("benefits.view");
  if (!runs.length) return <EmptyState compact icon={<Activity />} title="No runs yet" description="Runs appear when tasks, divisions or workflows start." />;
  return (
    <div className="overflow-x-auto">
      <table className={money ? "w-full min-w-[760px] text-sm" : "w-full min-w-[560px] text-sm"}>
        <thead>
          <tr className="border-b border-border text-left text-xs text-fg-subtle">
            <th className="px-4 py-2.5 font-medium">Run</th>
            <th className="px-3 py-2.5 font-medium">Status</th>
            <th className="px-3 py-2.5 font-medium">Started</th>
            <th className={money ? "px-3 py-2.5 text-right font-medium" : "px-4 py-2.5 text-right font-medium"}>Active time</th>
            {money && <th className="px-3 py-2.5 text-right font-medium">Model cost</th>}
            {money && <th className="px-4 py-2.5 text-right font-medium">Charge</th>}
          </tr>
        </thead>
        <tbody className="divide-y divide-border-subtle">
          {runs.map((r) => {
            const Icon = KIND_ICON[r.kind];
            return (
              <tr key={r.id} className="relative hover:bg-surface-2/60">
                <td className="px-4 py-2.5">
                  <Link href={`/runs/${r.id}`} className="flex items-center gap-3 after:absolute after:inset-0">
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-surface-2 text-fg-subtle"><Icon className="size-3.5" /></span>
                    <span className="min-w-0">
                      <span className="block max-w-[340px] truncate font-medium text-fg">{r.taskTitle ?? r.refName}</span>
                      {!hideRef && <span className="block truncate text-xs capitalize text-fg-subtle">{r.kind} · {r.refName}</span>}
                    </span>
                  </Link>
                </td>
                <td className="px-3 py-2.5"><RunStatusBadge status={r.status} /></td>
                <td className="px-3 py-2.5 text-fg-muted">{relTime(r.startedAt ?? r.createdAt)}</td>
                <td className={money ? "tnum px-3 py-2.5 text-right text-fg-muted" : "tnum px-4 py-2.5 text-right text-fg-muted"}>{r.activeSeconds ? duration(r.activeSeconds * 1000) : "–"}</td>
                {money && <td className="tnum px-3 py-2.5 text-right text-fg-muted">{r.costUsd ? usd(r.costUsd) : "–"}</td>}
                {money && <td className="tnum px-4 py-2.5 text-right font-medium text-fg">{kes(r.chargeKes, { decimals: r.chargeKes > 0 && r.chargeKes < 10 })}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
