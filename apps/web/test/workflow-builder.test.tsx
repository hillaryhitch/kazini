import { screen } from "@testing-library/react";
import { ReactFlowProvider } from "@xyflow/react";
import { WorkflowGraph } from "@kazini/shared";
import { StudioContext, type StudioData } from "@/components/workflow/context";
import { WorkflowNodeView } from "@/components/workflow/node";
import { NodePalette } from "@/components/workflow/palette";
import { NODE_META, outputHandles } from "@/lib/nodes";
import { fromFlow, toFlow, type KzNode } from "@/lib/graph";
import { renderWith } from "./utils";

const HIRE = { id: "h1", displayName: "Fraud Analyst", status: "active", template: { id: "t", name: "Fraud Analyst", title: "Fraud Analyst", category: "operations" } };
const studio = (over: Partial<StudioData> = {}): StudioData => ({ connectors: [], hires: [HIRE] as never, divisions: [], credentials: [], webhookUrl: null, agentSetup: {}, ...over });
const view = (data: KzNode["data"], s: StudioData) => renderWith(
  <ReactFlowProvider><StudioContext.Provider value={s}><WorkflowNodeView {...(({ id: "n", data, selected: false }) as unknown as React.ComponentProps<typeof WorkflowNodeView>)} /></StudioContext.Provider></ReactFlowProvider>);

describe("workflow builder", () => {
  it("offers the email trigger next to manual, schedule and webhook", () => {
    expect(NODE_META["trigger.email"]).toMatchObject({ label: "Email arrives", group: "Triggers" });
    const g = { nodes: [{ id: "t", type: "trigger.email", name: "Email arrives", position: { x: 0, y: 0 }, config: { fromContains: "@bank.example" } }, { id: "o", type: "output", name: "Result", position: { x: 300, y: 0 }, config: {} }], edges: [{ id: "e", source: "t", target: "o" }] };
    const back = fromFlow(toFlow(g as never).nodes, toFlow(g as never).edges);
    expect(WorkflowGraph.safeParse(back).success).toBe(true);
    expect(back.nodes[0]!.config).toEqual({ fromContains: "@bank.example" });
    expect(outputHandles("trigger.email", {})).toHaveLength(1);
  });
  it("palette lists every trigger, the hired agents, connectors and the logic steps", () => {
    renderWith(<StudioContext.Provider value={studio({ connectors: [{ key: "slack", name: "Slack", category: "communication", actions: [{ key: "post", name: "Post" }] }] as never })}><NodePalette onAdd={() => {}} hasTrigger={false} /></StudioContext.Provider>);
    for (const n of ["Manual trigger", "Schedule", "Webhook", "Email arrives", "Fraud Analyst", "Slack", "If", "Human approval", "Code"]) expect(screen.getAllByText(new RegExp(`^${n}`, "i")).length).toBeGreaterThan(0);
  });
  it("flags an agent step whose agent is not connected, and one that is not hired", () => {
    view({ kzType: "ai.agent", name: "Check", config: { hireId: "h1", prompt: "x" } }, studio({ agentSetup: { h1: ["Gmail", "Postgres"] } }));
    expect(screen.getByRole("note")).toHaveTextContent("Not connected to Gmail, Postgres");
  });
  it("flags an agent step whose hire no longer exists", () => {
    view({ kzType: "ai.agent", name: "Check", config: { hireId: "gone", prompt: "x" } }, studio());
    expect(screen.getByRole("note")).toHaveTextContent(/Not hired/);
  });
  it("shows no warning for a ready agent", () => {
    view({ kzType: "ai.agent", name: "Check", config: { hireId: "h1", prompt: "x" } }, studio());
    expect(screen.queryByRole("note")).toBeNull();
  });
});
