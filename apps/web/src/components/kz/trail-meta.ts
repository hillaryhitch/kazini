import {
  Archive, ArrowRightLeft, Ban, Brain, CheckCheck, CircleHelp, CirclePlay, CircleStop, Cpu, FileCog, GitBranch, Layers,
  MessageCircleReply, Route, ShieldAlert, ShieldCheck, Sparkles, Wrench, CornerDownRight, Scissors, type LucideIcon,
} from "lucide-react";
import { TRAIL_KINDS, type TrailKind } from "@kazini/shared";

export type TrailGroup = "decisions" | "model" | "tools" | "people" | "delegation" | "memory" | "policy" | "lifecycle";
export const TRAIL_GROUPS: Record<TrailGroup, string> = {
  decisions: "Decisions", model: "Model calls", tools: "Tool use", people: "Asks & approvals", delegation: "Delegation",
  memory: "Memory", policy: "Policy denials", lifecycle: "Runs & workflow steps",
};

/** Icon, label and tone for every trail kind (ARCHITECTURE §15.1). */
export const TRAIL_KIND_META: Record<TrailKind, { label: string; icon: LucideIcon; tone: string; group: TrailGroup }> = {
  "run.started": { label: "Run started", icon: CirclePlay, tone: "text-fg-subtle bg-surface-2", group: "lifecycle" },
  "run.finished": { label: "Run finished", icon: CircleStop, tone: "text-fg-subtle bg-surface-2", group: "lifecycle" },
  "context.built": { label: "Context built", icon: FileCog, tone: "text-fg-subtle bg-surface-2", group: "model" },
  "llm.request": { label: "Model request", icon: Cpu, tone: "text-accent-text bg-accent-soft", group: "model" },
  "llm.response": { label: "Model reply", icon: Sparkles, tone: "text-accent-text bg-accent-soft", group: "model" },
  decision: { label: "Decision", icon: Route, tone: "text-accent-text bg-accent-soft ring-1 ring-accent-border", group: "decisions" },
  "tool.call": { label: "Tool call", icon: Wrench, tone: "text-info bg-info-soft", group: "tools" },
  "tool.result": { label: "Tool result", icon: CornerDownRight, tone: "text-info bg-info-soft", group: "tools" },
  "approval.requested": { label: "Approval requested", icon: ShieldAlert, tone: "text-warning bg-warning-soft", group: "people" },
  "approval.decided": { label: "Approval decided", icon: ShieldCheck, tone: "text-success bg-success-soft", group: "people" },
  "ask.human": { label: "Asked a person", icon: CircleHelp, tone: "text-warning bg-warning-soft", group: "people" },
  "ask.answered": { label: "Person answered", icon: MessageCircleReply, tone: "text-success bg-success-soft", group: "people" },
  "delegation.created": { label: "Delegated", icon: ArrowRightLeft, tone: "text-accent-text bg-accent-soft", group: "delegation" },
  "delegation.completed": { label: "Delegation done", icon: CheckCheck, tone: "text-accent-text bg-accent-soft", group: "delegation" },
  "memory.read": { label: "Memory read", icon: Brain, tone: "text-accent-text bg-accent-soft", group: "memory" },
  "memory.write": { label: "Memory write", icon: Archive, tone: "text-accent-text bg-accent-soft", group: "memory" },
  "memory.compacted": { label: "Context compacted", icon: Layers, tone: "text-accent-text bg-accent-soft", group: "memory" },
  "policy.denied": { label: "Policy denied", icon: Ban, tone: "text-danger bg-danger-soft", group: "policy" },
  "workflow.node": { label: "Workflow step", icon: GitBranch, tone: "text-fg-subtle bg-surface-2", group: "lifecycle" },
  "trail.purged": { label: "Retention purge", icon: Scissors, tone: "text-fg-subtle bg-surface-2", group: "lifecycle" },
  "run.blocked": { label: "Run blocked: needs setup", icon: Ban, tone: "text-warning bg-warning-soft", group: "policy" },
  "gateway.request": { label: "IDE gateway request", icon: Cpu, tone: "text-accent-text bg-accent-soft", group: "model" },
};
export const trailKindMeta = (k: string) => TRAIL_KIND_META[k as TrailKind] ?? { label: k, icon: FileCog, tone: "text-fg-subtle bg-surface-2", group: "lifecycle" as TrailGroup };

/** Kind filter options, grouped in a stable order. */
export const TRAIL_KIND_OPTIONS = (Object.keys(TRAIL_GROUPS) as TrailGroup[]).flatMap((g) =>
  TRAIL_KINDS.filter((k) => TRAIL_KIND_META[k].group === g).map((k) => ({ value: k, label: TRAIL_KIND_META[k].label, hint: TRAIL_GROUPS[g] })));

export const DENIAL_LABEL: Record<string, string> = {
  tool_not_granted: "Tool not granted", budget_exhausted: "Budget exhausted", approval_rejected: "Approval rejected",
  sandbox_violation: "Sandbox violation", ssrf_blocked: "Blocked address", memory_rejected: "Memory rejected",
  credential_mismatch: "Credential not allowed for host", max_steps_reached: "Step limit reached", cancelled: "Cancelled",
};
