import { cn } from "@/lib/utils";
import type { HTMLAttributes } from "react";

const tones = {
  neutral: "bg-surface-2 text-fg-muted border-border",
  accent: "bg-accent-soft text-accent-text border-accent-border",
  success: "bg-success-soft text-success border-[color-mix(in_srgb,var(--success)_22%,transparent)]",
  warning: "bg-warning-soft text-warning border-[color-mix(in_srgb,var(--warning)_25%,transparent)]",
  danger: "bg-danger-soft text-danger border-[color-mix(in_srgb,var(--danger)_22%,transparent)]",
  info: "bg-info-soft text-info border-[color-mix(in_srgb,var(--info)_22%,transparent)]",
  outline: "bg-transparent text-fg-muted border-border",
} as const;
export type BadgeTone = keyof typeof tones;

export function Badge({ tone = "neutral", className, dot, ...props }: HTMLAttributes<HTMLSpanElement> & { tone?: BadgeTone; dot?: boolean }) {
  return (
    <span
      className={cn("inline-flex h-5 items-center gap-1 whitespace-nowrap rounded-[5px] border px-1.5 text-2xs font-medium [&_svg]:size-3", tones[tone], className)}
      {...props}
    >
      {dot && <span className="size-1.5 rounded-full bg-current" aria-hidden />}
      {props.children}
    </span>
  );
}
