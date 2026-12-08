import { WorkflowGraph, type NodeType } from "@kazini/shared";
import type { Edge, Node } from "@xyflow/react";

export interface KzNodeData extends Record<string, unknown> {
  kzType: NodeType;
  name: string;
  config: Record<string, unknown>;
  exec?: { status: "running" | "success" | "error" | "waiting"; durationMs?: number; output?: unknown; error?: string };
}
export type KzNode = Node<KzNodeData, "kz">;

/** WorkflowGraph (contract §7) -> React Flow nodes/edges. */
export function toFlow(graph: WorkflowGraph): { nodes: KzNode[]; edges: Edge[] } {
  return {
    nodes: graph.nodes.map((n) => ({ id: n.id, type: "kz", position: { ...n.position }, data: { kzType: n.type, name: n.name, config: n.config ?? {} } })),
    edges: graph.edges.map((e) => ({ id: e.id, source: e.source, target: e.target, ...(e.sourceHandle ? { sourceHandle: e.sourceHandle } : {}), type: "smoothstep" })),
  };
}

/** React Flow state -> WorkflowGraph, validated against the shared zod schema (throws ZodError if invalid). */
export function fromFlow(nodes: Array<Pick<KzNode, "id" | "position" | "data">>, edges: Array<Pick<Edge, "id" | "source" | "target" | "sourceHandle">>): WorkflowGraph {
  const graph = {
    nodes: nodes.map((n) => ({ id: n.id, type: n.data.kzType, name: n.data.name, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) }, config: n.data.config ?? {} })),
    edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target, ...(e.sourceHandle ? { sourceHandle: e.sourceHandle } : {}) })),
  };
  return WorkflowGraph.parse(graph);
}

export function safeFromFlow(nodes: Parameters<typeof fromFlow>[0], edges: Parameters<typeof fromFlow>[1]): { ok: true; graph: WorkflowGraph } | { ok: false; errors: string[] } {
  const r = WorkflowGraph.safeParse({
    nodes: nodes.map((n) => ({ id: n.id, type: n.data.kzType, name: n.data.name, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) }, config: n.data.config ?? {} })),
    edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target, ...(e.sourceHandle ? { sourceHandle: e.sourceHandle } : {}) })),
  });
  return r.success ? { ok: true, graph: r.data } : { ok: false, errors: r.error.issues.map((i) => i.message) };
}

export function nextNodeId(existing: string[]) {
  let i = existing.length + 1;
  while (existing.includes(`n${i}`)) i++;
  return `n${i}`;
}
export function uniqueName(base: string, existing: string[]) {
  if (!existing.includes(base)) return base;
  let i = 2;
  while (existing.includes(`${base} ${i}`)) i++;
  return `${base} ${i}`;
}
