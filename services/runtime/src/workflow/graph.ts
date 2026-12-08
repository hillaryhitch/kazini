/**
 * Static analysis of a workflow graph: scopes (main + one per logic.loop body), in-scope edges,
 * topological order and cycle detection. See README "Workflow semantics".
 */
import type { WorkflowGraph, WorkflowNode } from "@kazini/shared";

type Edge = WorkflowGraph["edges"][number];

export interface Scope {
  /** null = main scope, otherwise the loop node id that owns this body. */
  owner: string | null;
  nodes: string[]; // topological order
  /** In-scope incoming edges per node (entry edges from the owning loop included). */
  incoming: Map<string, Edge[]>;
  /** In-scope outgoing edges per node. */
  outgoing: Map<string, Edge[]>;
  /** For loop scopes: edges from the loop node (handle "loop") into the body. */
  entryEdges: Edge[];
  /** Nodes with no in-scope successors (their outputs form an iteration's result). */
  sinks: string[];
}

export interface AnalyzedGraph {
  byId: Map<string, WorkflowNode>;
  byName: Map<string, WorkflowNode>;
  main: Scope;
  loops: Map<string, Scope>;
  trigger: WorkflowNode | null;
}

export class GraphError extends Error {}

const LOOP_HANDLE = "loop";

function reach(starts: string[], out: Map<string, Edge[]>, stop: Set<string>): Set<string> {
  const seen = new Set<string>();
  const stack = [...starts];
  while (stack.length) {
    const n = stack.pop()!;
    if (seen.has(n) || stop.has(n)) continue;
    seen.add(n);
    for (const e of out.get(n) ?? []) stack.push(e.target);
  }
  return seen;
}

export function analyzeGraph(g: WorkflowGraph): AnalyzedGraph {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const byName = new Map(g.nodes.map((n) => [n.name, n]));
  const outAll = new Map<string, Edge[]>();
  for (const e of g.edges) outAll.set(e.source, [...(outAll.get(e.source) ?? []), e]);

  // Loop bodies: reachable via the "loop" handle, excluding what is reachable via "done" and the loop itself.
  const bodies = new Map<string, Set<string>>();
  for (const n of g.nodes.filter((x) => x.type === "logic.loop")) {
    const outs = outAll.get(n.id) ?? [];
    const loopTargets = outs.filter((e) => e.sourceHandle === LOOP_HANDLE).map((e) => e.target);
    const doneTargets = outs.filter((e) => e.sourceHandle !== LOOP_HANDLE).map((e) => e.target);
    const done = reach(doneTargets, outAll, new Set([n.id]));
    const body = reach(loopTargets, outAll, new Set([n.id]));
    for (const d of done) body.delete(d);
    bodies.set(n.id, body);
  }
  // Innermost owner of each node = the loop with the smallest body containing it.
  const owner = new Map<string, string | null>();
  for (const n of g.nodes) {
    let best: string | null = null;
    let bestSize = Infinity;
    for (const [loopId, body] of bodies) if (body.has(n.id) && body.size < bestSize) [best, bestSize] = [loopId, body.size];
    owner.set(n.id, best);
  }

  const buildScope = (scopeOwner: string | null): Scope => {
    const members = g.nodes.filter((n) => owner.get(n.id) === scopeOwner).map((n) => n.id);
    const set = new Set(members);
    const incoming = new Map<string, Edge[]>(members.map((m) => [m, []]));
    const outgoing = new Map<string, Edge[]>(members.map((m) => [m, []]));
    const entryEdges: Edge[] = [];
    for (const e of g.edges) {
      if (set.has(e.source) && set.has(e.target)) {
        incoming.get(e.target)!.push(e);
        outgoing.get(e.source)!.push(e);
      } else if (scopeOwner && e.source === scopeOwner && e.sourceHandle === LOOP_HANDLE && set.has(e.target)) {
        entryEdges.push(e);
        incoming.get(e.target)!.push(e);
      }
    }
    // Kahn's algorithm over in-scope edges (entry edges come from outside, so they don't count).
    const indeg = new Map(members.map((m) => [m, incoming.get(m)!.filter((e) => set.has(e.source)).length]));
    const queue = members.filter((m) => indeg.get(m) === 0);
    const order: string[] = [];
    while (queue.length) {
      const n = queue.shift()!;
      order.push(n);
      for (const e of outgoing.get(n)!) {
        indeg.set(e.target, indeg.get(e.target)! - 1);
        if (indeg.get(e.target) === 0) queue.push(e.target);
      }
    }
    if (order.length !== members.length) {
      const stuck = members.filter((m) => !order.includes(m)).map((m) => byId.get(m)!.name);
      throw new GraphError(`workflow graph has a cycle (only edges back into a logic.loop node are allowed): ${stuck.slice(0, 5).join(", ")}`);
    }
    const sinks = order.filter((m) => outgoing.get(m)!.length === 0);
    return { owner: scopeOwner, nodes: order, incoming, outgoing, entryEdges, sinks };
  };

  const main = buildScope(null);
  const loops = new Map<string, Scope>();
  for (const loopId of bodies.keys()) loops.set(loopId, buildScope(loopId));
  const trigger = g.nodes.find((n) => n.type.startsWith("trigger.")) ?? null;
  if (trigger && owner.get(trigger.id) !== null) throw new GraphError("the trigger cannot be inside a loop body");
  return { byId, byName, main, loops, trigger };
}

/** Is this edge activated by a node that finished with `handle`? */
export function edgeMatches(e: Edge, handle: string | null, defaultHandle: string | null): boolean {
  const h = e.sourceHandle && !["main", "output", "out"].includes(e.sourceHandle) ? e.sourceHandle : null;
  if (h === null) return handle === null || handle === defaultHandle;
  return h === handle;
}
