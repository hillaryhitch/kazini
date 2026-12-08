"use client";
import { Background, BackgroundVariant, Controls, Handle, Position, ReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useRouter } from "next/navigation";
import { memo, useMemo } from "react";
import type { AgentCategoryT } from "@/lib/types";
import { cn } from "@/lib/utils";
import { AgentPortrait } from "./portrait";
import { LiveDot } from "./status";

export interface OrgMember {
  key: string;
  name: string;
  role: string;
  category: AgentCategoryT;
  seed: string;
  reportsTo: string | null;
  status?: "idle" | "working" | "waiting_approval";
  currentTask?: string | null;
  href?: string;
}
type OrgNodeData = OrgMember & { lead: boolean } & Record<string, unknown>;

const W = 232, H = 88, GAP_X = 28, GAP_Y = 64;

/** Simple tidy-tree layout: each subtree gets width proportional to its leaf count. */
export function layoutOrg(members: OrgMember[]) {
  const children = new Map<string | null, OrgMember[]>();
  for (const m of members) children.set(m.reportsTo, [...(children.get(m.reportsTo) ?? []), m]);
  const leaves = (k: string): number => { const c = children.get(k) ?? []; return c.length ? c.reduce((s, x) => s + leaves(x.key), 0) : 1; };
  const pos = new Map<string, { x: number; y: number }>();
  const place = (m: OrgMember, left: number, depth: number) => {
    const span = leaves(m.key) * (W + GAP_X);
    pos.set(m.key, { x: left + span / 2 - W / 2, y: depth * (H + GAP_Y) });
    let cursor = left;
    for (const c of children.get(m.key) ?? []) { place(c, cursor, depth + 1); cursor += leaves(c.key) * (W + GAP_X); }
  };
  let left = 0;
  for (const root of children.get(null) ?? []) { place(root, left, 0); left += leaves(root.key) * (W + GAP_X); }
  return pos;
}

const OrgNode = memo(function OrgNode({ data }: NodeProps<Node<OrgNodeData>>) {
  const working = data.status === "working";
  const waiting = data.status === "waiting_approval";
  return (
    <div className={cn("flex h-[88px] w-[232px] flex-col justify-center rounded-xl border bg-surface px-3 shadow-sm transition-shadow hover:shadow-md",
      data.lead ? "border-accent-border ring-3 ring-accent-soft" : "border-border", data.href && "cursor-pointer")}>
      <Handle type="target" position={Position.Top} className="!size-1.5 !min-h-0 !min-w-0 !border-0 !bg-border-strong" isConnectable={false} />
      <div className="flex items-center gap-2.5">
        <span className="relative">
          <AgentPortrait seed={data.seed} category={data.category} size={36} name={data.name} />
          {data.status && <span className={cn("absolute -right-1 -bottom-1 flex size-3.5 items-center justify-center rounded-full bg-surface")}><span className={cn("size-2 rounded-full", working ? "bg-info" : waiting ? "bg-warning" : "bg-success")} />{(working || waiting) && <span className={cn("absolute inset-[3px] rounded-full animate-pulse-ring", working ? "bg-accent" : "bg-warning")} />}</span>}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-fg">{data.name}</p>
          <p className="truncate text-xs text-fg-subtle">{data.role}</p>
        </div>
        {data.lead && <span className="rounded-[4px] bg-accent-soft px-1.5 py-px text-2xs font-medium text-accent-text">Lead</span>}
      </div>
      <p className={cn("mt-2 flex items-center gap-1.5 truncate text-xs", working ? "text-fg-muted" : waiting ? "text-warning" : "text-fg-subtle")}>
        {working && <LiveDot />}
        <span className="truncate">{waiting ? `Waiting: ${data.currentTask ?? "approval"}` : data.currentTask ?? (data.status ? "Available" : "Will be hired when you start")}</span>
      </p>
      <Handle type="source" position={Position.Bottom} className="!size-1.5 !min-h-0 !min-w-0 !border-0 !bg-border-strong" isConnectable={false} />
    </div>
  );
});
const nodeTypes = { org: OrgNode };

export function OrgChart({ members, height = 420, interactive = true, className }: { members: OrgMember[]; height?: number; interactive?: boolean; className?: string }) {
  const router = useRouter();
  const { nodes, edges } = useMemo(() => {
    const pos = layoutOrg(members);
    const nodes: Node<OrgNodeData>[] = members.map((m) => ({ id: m.key, type: "org", position: pos.get(m.key) ?? { x: 0, y: 0 }, data: { ...m, lead: m.reportsTo === null }, draggable: false, selectable: !!m.href, focusable: !!m.href, ariaLabel: `${m.name}, ${m.role}` }));
    const edges: Edge[] = members.filter((m) => m.reportsTo).map((m) => ({
      id: `${m.reportsTo}-${m.key}`, source: m.reportsTo!, target: m.key, type: "smoothstep", animated: m.status === "working",
      style: m.status === "working" ? { stroke: "var(--accent)", strokeWidth: 1.5 } : undefined,
    }));
    return { nodes, edges };
  }, [members]);
  return (
    <div style={{ height }} className={cn("relative overflow-hidden rounded-lg", className)} role="figure" aria-label="Division org chart">
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView fitViewOptions={{ padding: 0.18, maxZoom: 1 }} minZoom={0.4} maxZoom={1.5}
        nodesDraggable={false} nodesConnectable={false} elementsSelectable={interactive} panOnDrag={interactive} zoomOnScroll={false} zoomOnPinch={interactive} preventScrolling={false}
        onNodeClick={(_, n) => n.data.href && router.push(n.data.href)} proOptions={{ hideAttribution: true }}>
        <Background variant={BackgroundVariant.Dots} gap={16} size={1} color="var(--grid-dot)" />
        {interactive && <Controls showInteractive={false} position="bottom-right" />}
      </ReactFlow>
    </div>
  );
}
