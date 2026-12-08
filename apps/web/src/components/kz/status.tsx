import type { RunStatus } from "@kazini/shared";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { Hire, TaskStatusT } from "@/lib/types";

export const RUN_STATUS: Record<RunStatus, { label: string; tone: BadgeTone }> = {
  queued: { label: "Queued", tone: "neutral" },
  running: { label: "Running", tone: "accent" },
  waiting_approval: { label: "Needs approval", tone: "warning" },
  succeeded: { label: "Succeeded", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  budget_exhausted: { label: "Budget reached", tone: "danger" },
};
export function RunStatusBadge({ status }: { status: RunStatus }) {
  const s = RUN_STATUS[status];
  return <Badge tone={s.tone}>{status === "running" ? <LiveDot className="mr-0.5" /> : <span className="size-1.5 rounded-full bg-current" aria-hidden />}{s.label}</Badge>;
}

export const TASK_STATUS: Record<TaskStatusT, { label: string; tone: BadgeTone }> = {
  todo: { label: "To do", tone: "neutral" },
  in_progress: { label: "In progress", tone: "accent" },
  waiting_approval: { label: "Waiting approval", tone: "warning" },
  done: { label: "Done", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

/** Pulsing dot for live work. Respects reduced motion via global CSS. */
export function LiveDot({ className, tone = "accent" }: { className?: string; tone?: "accent" | "warning" | "success" }) {
  const c = tone === "warning" ? "bg-warning" : tone === "success" ? "bg-success" : "bg-info";
  return (
    <span className={cn("relative inline-flex size-1.5", className)} aria-hidden>
      <span className={cn("absolute inset-0 rounded-full animate-pulse-ring", c)} />
      <span className={cn("relative inline-flex size-1.5 rounded-full", c)} />
    </span>
  );
}

export function HireStateBadge({ hire }: { hire: Pick<Hire, "status" | "activity"> }) {
  if (hire.status === "paused") return <Badge tone="neutral">Paused</Badge>;
  if (hire.status === "released") return <Badge tone="outline">Released</Badge>;
  if (hire.activity === "working") return <Badge tone="accent"><LiveDot className="mr-0.5" />Working</Badge>;
  if (hire.activity === "waiting_approval") return <Badge tone="warning"><LiveDot tone="warning" className="mr-0.5" />Waiting on you</Badge>;
  return <Badge tone="success" dot>Available</Badge>;
}
