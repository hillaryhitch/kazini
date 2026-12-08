import type { RunUsage } from "@/lib/types";
import { kes, num } from "@/lib/format";
import { Card } from "@/components/ui/card";

/** Active minutes per agent and in total. Money (rate and charge) is shown only to roles with benefits.view. */
export function UsageByAgent({ usage, money }: { usage: RunUsage; money: boolean }) {
  const peak = Math.max(1, ...usage.byAgent.map((a) => a.activeMinutes));
  return (
    <Card className="mt-6 p-5" data-testid="usage-by-agent">
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h2 className="text-md font-semibold text-fg">Usage by agent</h2>
        <p className="text-xs text-fg-subtle">Each agent is billed for its own minutes at its own rate.</p>
      </div>
      <ul className="divide-y divide-border-subtle">
        {usage.byAgent.map((a) => (
          <li key={a.hireId ?? a.displayName} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-2.5 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto]">
            <div className="min-w-0"><p className="truncate text-sm font-medium text-fg">{a.displayName}</p>{a.role && <p className="truncate text-xs text-fg-subtle">{a.role}</p>}</div>
            <span className="hidden h-1.5 overflow-hidden rounded-full bg-surface-3 sm:block" aria-hidden><span className="block h-full rounded-full bg-accent" style={{ width: `${(a.activeMinutes / peak) * 100}%` }} /></span>
            <div className="tnum text-right text-sm">
              <span className="font-medium text-fg">{num(a.activeMinutes)} min</span>
              {money && a.chargeKes !== undefined && <span className="ml-3 text-fg-subtle">{a.hourlyRateKes != null ? `${kes(a.hourlyRateKes)}/h · ` : ""}{kes(a.chargeKes, { decimals: true })}</span>}
            </div>
          </li>
        ))}
      </ul>
      <div className="tnum mt-1 flex justify-between border-t border-border pt-3 text-sm font-semibold text-fg" data-testid="usage-total">
        <span>Total</span>
        <span>{num(usage.totalActiveMinutes)} min{money && usage.totalChargeKes !== undefined ? ` · ${kes(usage.totalChargeKes, { decimals: true })}` : ""}</span>
      </div>
    </Card>
  );
}
