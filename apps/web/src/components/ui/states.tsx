"use client";
import type { ReactNode } from "react";
import { AlertTriangle, RotateCw } from "lucide-react";
import { Button } from "./button";
import { cn } from "@/lib/utils";
import { ApiError } from "@/lib/api";

export function EmptyState({ icon, title, description, action, className, compact }: { icon?: ReactNode; title: string; description?: ReactNode; action?: ReactNode; className?: string; compact?: boolean }) {
  return (
    <div className={cn("flex flex-col items-center justify-center text-center", compact ? "px-4 py-8" : "px-6 py-16", className)}>
      {icon && <div className="mb-3 flex size-10 items-center justify-center rounded-lg border border-border bg-surface-2 text-fg-subtle [&_svg]:size-5">{icon}</div>}
      <p className="text-md font-medium text-fg">{title}</p>
      {description && <p className="mt-1 max-w-sm text-sm text-fg-subtle">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, onRetry, className }: { error: unknown; onRetry?: () => void; className?: string }) {
  const e = error instanceof ApiError ? error : null;
  const title = e?.status === 403 ? "You don't have access to this" : e?.status === 404 ? "Not found" : "This didn't load";
  const msg = e?.message ?? (error instanceof Error ? error.message : "Something went wrong while loading.");
  return (
    <div role="alert" className={cn("flex flex-col items-center justify-center px-6 py-14 text-center", className)}>
      <div className="mb-3 flex size-10 items-center justify-center rounded-lg border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-danger-soft text-danger"><AlertTriangle className="size-5" /></div>
      <p className="text-md font-medium text-fg">{title}</p>
      <p className="mt-1 max-w-md text-sm text-fg-subtle">{msg}</p>
      {onRetry && e?.status !== 403 && <Button className="mt-4" size="sm" onClick={onRetry}><RotateCw /> Try again</Button>}
    </div>
  );
}

/** Thin budget/usage meter with an over-threshold tint. */
export function Meter({ value, max, className, label, tone }: { value: number; max: number; className?: string; label?: string; tone?: "accent" | "auto" }) {
  const ratio = max > 0 ? Math.min(1, value / max) : 0;
  const color = tone === "accent" ? "bg-accent" : ratio >= 0.9 ? "bg-danger" : ratio >= 0.75 ? "bg-warning" : "bg-accent";
  return (
    <div className={cn("h-1.5 w-full overflow-hidden rounded-full bg-surface-3", className)} role="meter" aria-valuenow={Math.round(value)} aria-valuemin={0} aria-valuemax={Math.round(max)} aria-label={label ?? "Usage"}>
      <div className={cn("h-full rounded-full transition-[width] duration-500", color)} style={{ width: `${ratio * 100}%` }} />
    </div>
  );
}
