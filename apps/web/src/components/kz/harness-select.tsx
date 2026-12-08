"use client";
import { HARNESS_HELP } from "@kazini/shared";
import { cn } from "@/lib/utils";

export type SelectableHarness = "opencode" | "handsfree";
const OPTIONS: Array<{ value: SelectableHarness; label: string; hint: string }> = [
  { value: "opencode", label: "OpenCode", hint: "The default. Works with any model." },
  { value: "handsfree", label: "Handsfree", hint: "Built for strong models: better results, lower cost." },
];

/**
 * Which harness runs this agent. Black and white, no colour. `recommended` marks Handsfree for a model the admin lists as strong;
 * it is only a pre-selection and a note: nothing is switched without a person choosing it.
 */
export function HarnessSelect({ value, onChange, recommended, model, disabled, handsfreeEnabled = true, id = "harness" }: {
  value: SelectableHarness; onChange: (v: SelectableHarness) => void; recommended?: boolean; model?: string; disabled?: boolean; handsfreeEnabled?: boolean; id?: string;
}) {
  return (
    <fieldset>
      <legend className="text-sm font-medium text-fg">Runs on</legend>
      <p id={`${id}-help`} className="mt-0.5 text-xs text-fg-subtle">{HARNESS_HELP}</p>
      <div role="radiogroup" aria-label="Runs on" aria-describedby={`${id}-help`} className="mt-2 grid gap-2 sm:grid-cols-2">
        {OPTIONS.map((o) => (
          <button key={o.value} type="button" role="radio" aria-checked={value === o.value} disabled={disabled} data-testid={`harness-${o.value}`} onClick={() => onChange(o.value)}
            className={cn("rounded-lg border p-3 text-left transition-colors disabled:opacity-50", value === o.value ? "border-fg bg-surface-2" : "border-border hover:border-fg-subtle")}>
            <span className="flex items-center gap-2 text-sm font-medium text-fg">
              <span aria-hidden className={cn("grid size-3.5 place-items-center rounded-full border", value === o.value ? "border-fg" : "border-border")}>{value === o.value && <span className="size-1.5 rounded-full bg-fg" />}</span>
              {o.label}
              {o.value === "handsfree" && recommended && <span className="rounded-[5px] border border-fg px-1 text-2xs font-medium text-fg">Recommended</span>}
            </span>
            <span className="mt-1 block text-xs text-fg-subtle">{o.hint}</span>
          </button>
        ))}
      </div>
      {recommended && <p className="mt-2 text-xs text-fg-subtle" data-testid="harness-recommendation">{model ? `${model} is on your list of strong models, so Handsfree is pre-selected. You can keep OpenCode.` : "This model is on your list of strong models, so Handsfree is pre-selected. You can keep OpenCode."}</p>}
      {!handsfreeEnabled && value === "handsfree" && <p className="mt-2 text-xs text-fg-subtle" data-testid="harness-disabled-note">Handsfree is switched off on this server; runs use OpenCode until it is switched on.</p>}
    </fieldset>
  );
}
