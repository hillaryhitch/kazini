"use client";
import { hoursNum } from "@/lib/format";
import { Meter } from "@/components/ui/states";
import { cn } from "@/lib/utils";

/** Budget shown as agent-hours: what everyone may see (KES amounts are owner/admin only). */
export function BudgetHours({ used, total, remaining, className, compact }: { used: number; total: number; remaining: number; className?: string; compact?: boolean }) {
  return (
    <div className={cn("min-w-0", className)}>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="tnum text-fg-muted"><b className="font-semibold text-fg">{hoursNum(used)}</b> of {hoursNum(total)} h</span>
        {!compact && <span className="tnum text-fg-subtle">{hoursNum(remaining)} h left</span>}
      </div>
      <Meter className="mt-1.5" value={used} max={total} label="Budget hours used" />
    </div>
  );
}
