import { WorkflowGraph } from "@kazini/shared";
import { fromFlow, nextNodeId, safeFromFlow, toFlow, uniqueName } from "@/lib/graph";

const graph: WorkflowGraph = {
  nodes: [
    { id: "t", type: "trigger.manual", name: "Start", position: { x: 0, y: 0 }, config: {} },
    { id: "if", type: "logic.if", name: "Big?", position: { x: 300.4, y: 10.6 }, config: { left: "{{ $json.words }}", op: "gt", right: 500 } },
    { id: "a", type: "ai.agent", name: "Explain", position: { x: 600, y: 0 }, config: { hireId: "9053ca68-524d-4880-ad4a-d1f5120d2c53", prompt: "Summarise" } },
    { id: "o", type: "output", name: "Result", position: { x: 900, y: 0 }, config: {} },
  ],
  edges: [
    { id: "e1", source: "t", target: "if" },
    { id: "e2", source: "if", target: "a", sourceHandle: "true" },
    { id: "e3", source: "a", target: "o" },
  ],
};

describe("workflow graph serialisation", () => {
  it("round-trips through React Flow and still satisfies the shared WorkflowGraph", () => {
    const flow = toFlow(graph);
    expect(flow.nodes).toHaveLength(4);
    expect(flow.edges.find((e) => e.id === "e2")?.sourceHandle).toBe("true");
    const back = fromFlow(flow.nodes, flow.edges);
    expect(WorkflowGraph.safeParse(back).success).toBe(true);
    expect(back.nodes[1]!.position).toEqual({ x: 300, y: 11 }); // rounded
    expect(back.nodes[1]!.config).toEqual(graph.nodes[1]!.config);
    expect(back.edges).toEqual(graph.edges);
  });
  it("omits sourceHandle when unset instead of sending null", () => {
    const back = fromFlow(toFlow(graph).nodes, [{ id: "e1", source: "t", target: "if", sourceHandle: null }]);
    expect("sourceHandle" in back.edges[0]!).toBe(false);
  });
  it("reports the shared schema's errors for broken graphs", () => {
    const flow = toFlow(graph);
    const dangling = safeFromFlow(flow.nodes, [...flow.edges, { id: "x", source: "a", target: "ghost" }]);
    expect(dangling).toMatchObject({ ok: false, errors: [expect.stringContaining("unknown node")] });
    const twoTriggers = safeFromFlow([...flow.nodes, { id: "t2", position: { x: 0, y: 0 }, data: { kzType: "trigger.webhook", name: "Hook", config: {} } }], flow.edges);
    expect(twoTriggers).toMatchObject({ ok: false, errors: [expect.stringContaining("at most one trigger")] });
  });
  it("generates unique ids and names", () => {
    expect(nextNodeId(["n1", "n3"])).toBe("n4");
    expect(nextNodeId(["n1", "n2"])).toBe("n3");
    expect(uniqueName("Slack", ["Slack", "Slack 2"])).toBe("Slack 3");
  });
});
