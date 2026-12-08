"use client";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { memo } from "react";
import { AlertCircle, CheckCircle2, Loader2, PauseCircle } from "lucide-react";
import { NODE_META, hasInput, outputHandles } from "@/lib/nodes";
import type { KzNode } from "@/lib/graph";
import { duration } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useStudio } from "./context";
import { ACTION_KIND_LABEL, actionKind, describeSchedule, manualFields } from "@/lib/node-settings";
import { pickConnection, useConnectionList } from "./node-connect";
import { AgentPortrait, ConnectorMark } from "@/components/kz/portrait";

const TONES = {
  accent: "bg-accent-soft text-accent-text",
  info: "bg-info-soft text-info",
  success: "bg-success-soft text-success",
  warning: "bg-warning-soft text-warning",
  neutral: "bg-surface-2 text-fg-muted",
} as const;
const OPS: Record<string, string> = { eq: "=", neq: "≠", gt: ">", gte: "≥", lt: "<", lte: "≤", contains: "contains", exists: "exists" };

export function useNodeSummary(data: KzNode["data"]): { text: string; lead?: React.ReactNode } {
  const { connectors, hires, divisions } = useStudio();
  const c = data.config;
  switch (data.kzType) {
    case "trigger.schedule": return { text: describeSchedule(String(c.cron ?? ""), String(c.timezone ?? "Africa/Nairobi")) };
    case "trigger.webhook": return { text: `${String(c.method ?? "POST")} request${c.auth === "hmac" ? ", HMAC signed" : ""}` };
    case "trigger.email": return { text: c.fromContains || c.subjectContains ? `Mail${c.fromContains ? ` from ${String(c.fromContains)}` : ""}${c.subjectContains ? ` about "${String(c.subjectContains)}"` : ""}` : "Any inbound mail" };
    case "trigger.manual": { const n = manualFields(c).length; return { text: n ? `Asks for ${manualFields(c).map((f) => f.label || f.key).slice(0, 3).join(", ")}${n > 3 ? "…" : ""}` : "Run from the studio or API" }; }
    case "connector.action": {
      const conn = connectors.find((x) => x.key === c.connector);
      const act = conn?.actions.find((a) => a.key === c.action);
      const kind = act ? ACTION_KIND_LABEL[actionKind(act.key, act.name, act.risk)] : null;
      const target = c.input && typeof c.input === "object" ? Object.entries(c.input as Record<string, unknown>).find(([k, v]) => /^(channel|table|folder|query|sheet|database|to|path)$/i.test(k) && typeof v === "string" && v)?.[1] as string | undefined : undefined;
      return conn ? { text: `${kind ? kind + " · " : ""}${conn.name}${target ? ` · ${target.slice(0, 40)}` : act ? ` · ${act.name}` : ""}`, lead: <ConnectorMark name={conn.name} category={conn.category} icon={conn.icon} iconType={conn.iconType} size={18} /> } : { text: "Choose a connector" };
    }
    case "http.request": return { text: `${String(c.method ?? "GET")} ${String(c.url || "URL not set")}` };
    case "logic.if": { const cond = (c.condition ?? {}) as Record<string, string>; return { text: cond.left ? `${cond.left.replace(/\{\{\s*|\s*\}\}/g, "")} ${OPS[cond.operator ?? "eq"] ?? ""} ${cond.right ?? ""}` : "Set a condition" }; }
    case "logic.switch": return { text: `On ${String(c.value || "value").replace(/\{\{\s*|\s*\}\}/g, "")}` };
    case "logic.loop": return { text: `Each of ${String(c.items ?? "").replace(/\{\{\s*|\s*\}\}/g, "")}` };
    case "logic.merge": return { text: c.mode === "first" ? "Continue on first branch" : "Wait for all branches" };
    case "logic.wait": return { text: `Wait ${String(c.amount ?? 0)} ${String(c.unit ?? "minutes")}` };
    case "data.set": return { text: `${Array.isArray(c.fields) ? c.fields.length : 0} fields` };
    case "code.js": return { text: "Sandboxed JavaScript" };
    case "ai.agent": { const h = hires.find((x) => x.id === c.hireId); if (c.hireId && !h) return { text: "Not hired. Hire this agent first." }; return h ? { text: `${h.displayName}${typeof c.maxMinutes === "number" ? ` · max ${c.maxMinutes} min` : ""}${c.passInput === true ? " · gets previous output" : ""}`, lead: <AgentPortrait seed={h.id} category={h.template.category} size={18} /> } : { text: "Choose a hire" }; }
    case "ai.division": { const d = divisions.find((x) => x.id === c.divisionId); return { text: d ? d.name : "Choose a division" }; }
    case "human.approval": return { text: c.message ? `Asks: ${String(c.message).replace(/\{\{\s*|\s*\}\}/g, "").slice(0, 48)}` : `A ${String(c.approvers ?? "manager")} approves · ${String(c.timeoutHours ?? 24)}h timeout` };
    case "output": return { text: "Workflow result" };
  }
}

export const WorkflowNodeView = memo(function WorkflowNodeView({ data, selected }: NodeProps<KzNode>) {
  const meta = NODE_META[data.kzType];
  const Icon = meta.icon;
  const summary = useNodeSummary(data);
  const { agentSetup, hires, connectors } = useStudio();
  const unmet = data.kzType === "ai.agent" ? agentSetup[String(data.config.hireId ?? "")] : undefined;
  const conns = useConnectionList();
  const connDef = data.kzType === "connector.action" ? connectors.find((x) => x.key === data.config.connector) : undefined;
  const needsConn = connDef && connDef.auth.type !== "none" && !data.config.credentialId ? !pickConnection(conns.data, connDef.key) : false;
  const notHired = data.kzType === "ai.agent" && Boolean(data.config.hireId) && hires.length > 0 && !hires.some((h) => h.id === data.config.hireId && h.status === "active");
  const handles = outputHandles(data.kzType, data.config);
  const exec = data.exec;
  const ring = exec?.status === "success" ? "border-success" : exec?.status === "error" ? "border-danger" : exec?.status === "running" ? "border-accent" : exec?.status === "waiting" ? "border-warning" : selected ? "border-accent" : "border-border";
  return (
    <div className={cn("relative w-[248px] rounded-xl border bg-surface shadow-sm transition-[border,box-shadow]", ring, selected && "ring-3 ring-accent-soft", exec?.status === "running" && "ring-3 ring-accent-soft")}
      aria-label={`${meta.label}: ${data.name}`}>
      {hasInput(data.kzType) && <Handle type="target" position={Position.Left} />}
      <div className="flex items-center gap-2.5 px-3 pt-2.5">
        <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-lg", TONES[meta.tone])}><Icon className="size-4" strokeWidth={1.75} /></span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-semibold leading-4 text-fg">{data.name}</p>
          <p className="truncate text-2xs text-fg-subtle">{meta.label}</p>
        </div>
        {exec && (
          <span className="flex items-center gap-1 text-2xs text-fg-subtle tnum">
            {exec.durationMs != null && duration(exec.durationMs)}
            {exec.status === "success" ? <CheckCircle2 className="size-4 text-success" aria-label="Succeeded" /> : exec.status === "error" ? <AlertCircle className="size-4 text-danger" aria-label="Failed" /> : exec.status === "waiting" ? <PauseCircle className="size-4 text-warning" aria-label="Waiting" /> : <Loader2 className="size-4 animate-spin text-accent-text" aria-label="Running" />}
          </span>
        )}
      </div>
      <div className="mx-3 mt-2 mb-2.5 flex items-center gap-1.5 rounded-md bg-surface-2 px-2 py-1 text-xs text-fg-muted">
        {summary.lead}<span className="truncate">{summary.text}</span>
      </div>
      {(unmet?.length || notHired) && !exec ? (
        <div role="note" className="mx-3 mb-2.5 -mt-1 flex items-center gap-1.5 rounded-md bg-warning-soft px-2 py-1 text-2xs font-medium text-warning">
          <AlertCircle className="size-3 shrink-0" />{notHired ? "Not hired: it can't run" : `Not connected to ${unmet!.join(", ")}`}
        </div>
      ) : null}
      {needsConn && !exec && conns.data && (
        <div role="note" className="mx-3 mb-2.5 -mt-1 flex items-center gap-1.5 rounded-md bg-warning-soft px-2 py-1 text-2xs font-medium text-warning"><AlertCircle className="size-3 shrink-0" />Not connected to {connDef!.name}</div>
      )}
      {exec?.status === "success" && exec.output !== undefined && (
        <div className="border-t border-border-subtle px-3 py-1.5 font-mono text-[10.5px] leading-4 text-fg-subtle"><span className="line-clamp-2 break-all">{JSON.stringify(exec.output)}</span></div>
      )}
      {exec?.status === "error" && exec.error && <div className="border-t border-border-subtle px-3 py-1.5 text-[11px] leading-4 text-danger"><span className="line-clamp-2">{exec.error}</span></div>}
      {handles.length === 1 && handles[0]!.id === undefined ? <Handle type="source" position={Position.Right} /> : handles.map((h, i) => (
        <div key={h.id} className="pointer-events-none absolute right-0 flex translate-x-full items-center" style={{ top: `${((i + 1) / (handles.length + 1)) * 100}%` }}>
          <span className="ml-2.5 -translate-y-1/2 rounded bg-bg px-1 text-2xs font-medium text-fg-subtle">{h.label}</span>
        </div>
      ))}
      {handles.length > 1 || handles[0]?.id !== undefined ? handles.map((h, i) => (
        <Handle key={h.id} id={h.id} type="source" position={Position.Right} style={{ top: `${((i + 1) / (handles.length + 1)) * 100}%` }}
          className={cn(h.id === "true" && "!border-success", h.id === "false" && "!border-danger")} />
      )) : null}
    </div>
  );
});
