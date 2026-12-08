import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import { CONNECTORS } from "@/lib/mock/connectors";
import { Inspector } from "@/components/workflow/inspector";
import { StudioContext, type StudioData } from "@/components/workflow/context";
import { WorkflowNodeView } from "@/components/workflow/node";
import { ReactFlowProvider } from "@xyflow/react";
import { ACTION_KIND_LABEL, actionKind, cronToSchedule, describeSchedule, manualInput, needsApproval, scheduleToCron } from "@/lib/node-settings";
import type { KzNode } from "@/lib/graph";
import type { Connection, Hire } from "@/lib/types";
import { renderWith } from "./utils";

afterEach(() => { vi.restoreAllMocks(); });

describe("node settings helpers", () => {
  it("turns a friendly schedule into a cron and back", () => {
    const base = { time: "09:30", weekday: 3, day: 15 };
    expect(scheduleToCron({ ...base, frequency: "daily" })).toBe("30 9 * * *");
    expect(scheduleToCron({ ...base, frequency: "weekdays" })).toBe("30 9 * * 1-5");
    expect(scheduleToCron({ ...base, frequency: "weekly" })).toBe("30 9 * * 3");
    expect(scheduleToCron({ ...base, frequency: "monthly" })).toBe("30 9 15 * *");
    expect(scheduleToCron({ ...base, frequency: "hourly" })).toBe("30 * * * *");
    for (const f of ["daily", "weekdays", "weekly", "monthly"] as const) expect(cronToSchedule(scheduleToCron({ ...base, frequency: f }))).toMatchObject({ frequency: f, time: "09:30" });
    expect(cronToSchedule("*/15 * * * *").frequency).toBe("custom");
    expect(describeSchedule("0 7 * * 1-5", "Africa/Nairobi")).toBe("Weekdays at 07:00 Nairobi");
  });
  it("classifies actions and requires approval for deletes and high-risk actions", () => {
    expect(actionKind("search", "Search messages")).toBe("read");
    expect(actionKind("send_email", "Send email", "high")).toBe("send");
    expect(actionKind("update_record", "Update record", "high")).toBe("write");
    expect(actionKind("delete_row", "Delete row")).toBe("delete");
    expect(needsApproval("delete", "low")).toBe(true);
    expect(needsApproval("read", "low")).toBe(false);
    expect(needsApproval("write", "high")).toBe(true);
    expect(ACTION_KIND_LABEL.write).toBe("Create or update");
  });
  it("builds a run input from the manual trigger's fields", () => {
    const f = [{ key: "invoiceNo", label: "Invoice number" }, { key: "amount", type: "number" as const }, { key: "urgent", type: "boolean" as const }];
    expect(manualInput(f, { invoiceNo: " INV-7 ", amount: "4000", urgent: true })).toEqual({ input: { invoiceNo: "INV-7", amount: 4000, urgent: true }, errors: {} });
    expect(manualInput(f, { invoiceNo: "", amount: "abc" }).errors).toEqual({ invoiceNo: "Invoice number is required", amount: "amount must be a number" });
  });
});

const HIRE = { id: "h1", templateId: "t1", displayName: "Email Manager", status: "active", budgetCapKes: 5000, spentKes: 0, budgetHoursRemaining: 10, template: { id: "t1", name: "Email Manager", title: "Email agent", category: "operations", hourlyRateKes: 300 } } as unknown as Hire;
const studio = (over: Partial<StudioData> = {}): StudioData => ({ connectors: CONNECTORS, hires: [HIRE], divisions: [], credentials: [], webhookUrl: null, agentSetup: {}, ...over });
const mkNode = (kzType: string, config: Record<string, unknown>): KzNode => ({ id: "n1", type: "kz", position: { x: 0, y: 0 }, data: { kzType: kzType as never, name: "Step", config } });
function panel(node: KzNode, ctx = studio(), role: "owner" | "member" = "owner") {
  const onChange = vi.fn();
  renderWith(<StudioContext.Provider value={ctx}><Inspector node={node} onChange={onChange} onDelete={() => {}} nodeNames={[]} /></StudioContext.Provider>, role);
  return onChange;
}
const last = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.at(-1)![0].config as Record<string, unknown>;

describe("trigger settings", () => {
  it("edits the schedule as frequency, time and time zone", async () => {
    vi.spyOn(api.connections, "list").mockResolvedValue([]);
    const onChange = panel(mkNode("trigger.schedule", { cron: "0 7 * * 1-5", timezone: "Africa/Nairobi" }));
    expect(screen.getByLabelText("Frequency")).toHaveTextContent("Weekdays");
    fireEvent.change(screen.getByLabelText("Time"), { target: { value: "09:30" } });
    expect(last(onChange)).toMatchObject({ cron: "30 9 * * 1-5" });
  });
  it("lets the manual trigger declare input fields", async () => {
    const user = userEvent.setup();
    const onChange = panel(mkNode("trigger.manual", {}));
    await user.click(screen.getByRole("button", { name: /Add field/ }));
    expect(last(onChange)).toEqual({ inputs: [{ key: "field1", label: "", type: "text" }] });
  });
  it("email trigger filters are editable", () => {
    const onChange = panel(mkNode("trigger.email", { fromContains: "" }));
    fireEvent.change(screen.getByLabelText("Sender contains"), { target: { value: "@bank.example" } });
    expect(last(onChange)).toMatchObject({ fromContains: "@bank.example" });
  });
});

describe("agent settings", () => {
  it("sets instruction, passing the previous output and a minutes cap", async () => {
    vi.spyOn(api.connections, "setup").mockResolvedValue({ needsSetup: false, items: [] });
    vi.spyOn(api.catalog, "agents").mockResolvedValue([]);
    const onChange = panel(mkNode("ai.agent", { hireId: "h1", prompt: "Summarise" }));
    await user_click(screen.getByRole("checkbox", { name: /previous step/i }));
    expect(last(onChange)).toMatchObject({ passInput: true });
    fireEvent.change(screen.getByLabelText("Maximum minutes"), { target: { value: "30" } });
    expect(last(onChange)).toMatchObject({ maxMinutes: 30 });
  });
  it("clearing the minutes cap removes it", () => {
    const onChange = panel(mkNode("ai.agent", { hireId: "h1", prompt: "x", maxMinutes: 30 }));
    fireEvent.change(screen.getByLabelText("Maximum minutes"), { target: { value: "" } });
    expect(last(onChange)).not.toHaveProperty("maxMinutes");
  });

  it("shows required connections with Connect here, and the row turns Connected after saving", async () => {
    const user = userEvent.setup();
    vi.spyOn(api.catalog, "agents").mockResolvedValue([]);
    vi.spyOn(api.connections, "setup").mockResolvedValue({ needsSetup: true, items: [{ requirement: "slack", alternatives: ["slack"], satisfied: false, via: null, connector: "slack" }] });
    const saved: Connection = { id: "c1", name: "Slack credential", connector: "slack", type: "bearer", maskedHint: "••••1234", scope: "user", ownerName: "Grace", mine: true, removable: true, createdAt: "2026-11-30T00:00:00Z" };
    const list = vi.spyOn(api.connections, "list").mockResolvedValue([]);
    vi.spyOn(api.connectors, "list").mockResolvedValue(CONNECTORS);
    const create = vi.spyOn(api.connections, "create").mockImplementation(async () => { list.mockResolvedValue([saved]); return { ...saved } as never; });
    panel(mkNode("ai.agent", { hireId: "h1", prompt: "x" }));
    const row = await screen.findByTestId("connect-slack");
    expect(within(row).getByText("slack")).toBeInTheDocument();
    await user.click(within(row).getByRole("button", { name: /Connect here/ }));
    const dlg = await screen.findByRole("dialog");
    const token = within(dlg).getAllByLabelText(/token|key/i, { selector: "input" })[0]!;
    await user.type(token, "xoxb-test-12345");
    await user.click(within(dlg).getByRole("button", { name: /Save credential/ }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(JSON.stringify(create.mock.calls[0])).toContain("xoxb-test-12345"); // the secret goes to the vault endpoint only
    await waitFor(() => expect(within(screen.getByTestId("connect-slack")).getByText(/Connected/)).toBeInTheDocument());
  });

  it("an admin can hire an agent that is not hired yet; a member can only request it", async () => {
    const user = userEvent.setup();
    const tpl = { id: "t9", name: "Finance", title: "Finance", category: "finance", hourlyRateKes: 400 };
    vi.spyOn(api.catalog, "agents").mockResolvedValue([tpl] as never);
    const create = vi.spyOn(api.hires, "create").mockResolvedValue({ id: "h9", displayName: "Finance" } as never);
    const admin = panel(mkNode("ai.agent", { templateId: "t9", prompt: "x" }), studio({ hires: [] }));
    await user.click(await screen.findByRole("button", { name: /Hire Finance/ }));
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ templateId: "t9", budgetCapKes: 8000 })));
    await waitFor(() => expect(last(admin)).toMatchObject({ hireId: "h9" }));
    expect(last(admin)).not.toHaveProperty("templateId");
  });
  it("a member sees Request, not Hire", async () => {
    vi.spyOn(api.catalog, "agents").mockResolvedValue([{ id: "t9", name: "Finance", title: "Finance", category: "finance", hourlyRateKes: 400 }] as never);
    panel(mkNode("ai.agent", { templateId: "t9", prompt: "x" }), studio({ hires: [] }), "member");
    expect(await screen.findByRole("button", { name: /Request Finance/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Hire Finance/ })).toBeNull();
  });
});

async function user_click(el: HTMLElement) { await userEvent.setup().click(el); }

describe("connector settings", () => {
  it("shows what the action does and forces approval for a delete", () => {
    vi.spyOn(api.connections, "list").mockResolvedValue([]);
    const onChange = panel(mkNode("connector.action", { connector: "salesforce", action: "update_record", input: {} }));
    expect(screen.getByTestId("action-kind")).toHaveTextContent("Create or update");
    const box = screen.getByRole("checkbox", { name: /Ask an approver/ });
    expect(box).toBeChecked(); expect(box).toBeDisabled();
    expect(onChange).not.toHaveBeenCalled();
  });
  it("database steps offer read only vs can change data, with the database connection form inline", async () => {
    const user = userEvent.setup();
    vi.spyOn(api.connections, "list").mockResolvedValue([]);
    vi.spyOn(api.connectors, "list").mockResolvedValue(CONNECTORS);
    const onChange = panel(mkNode("connector.action", { connector: "postgres", action: "query", input: { sql: "select 1" } }));
    expect(screen.getByRole("radio", { name: "Read only" })).toBeChecked();
    await user.click(screen.getByRole("radio", { name: "Can change data" }));
    expect(last(onChange)).toMatchObject({ action: "execute", requireApproval: true });
    await user.click(within(screen.getByTestId("node-connection")).getByRole("button", { name: /Connect here/ }));
    const dlg = await screen.findByRole("dialog");
    for (const l of ["Host", "Database", "User", "Password"]) expect(within(dlg).getByLabelText(new RegExp(l, "i"))).toBeInTheDocument();
  });
  it("never writes a credential value into the step", () => {
    vi.spyOn(api.connections, "list").mockResolvedValue([]);
    const onChange = panel(mkNode("connector.action", { connector: "slack", action: "post_message", input: {} }));
    fireEvent.change(screen.getByLabelText(/Channel/i), { target: { value: "#ops" } });
    expect(JSON.stringify(last(onChange))).not.toMatch(/password|token|secret/i);
  });
});

describe("canvas summary", () => {
  const view = (data: KzNode["data"]) => renderWith(<ReactFlowProvider><StudioContext.Provider value={studio()}><WorkflowNodeView {...(({ id: "n", data, selected: false }) as unknown as React.ComponentProps<typeof WorkflowNodeView>)} /></StudioContext.Provider></ReactFlowProvider>);
  it("summarises an agent step's settings and a schedule", () => {
    vi.spyOn(api.connections, "list").mockResolvedValue([]);
    view({ kzType: "ai.agent", name: "Check", config: { hireId: "h1", prompt: "x", maxMinutes: 15, passInput: true } });
    expect(screen.getByText(/max 15 min · gets previous output/)).toBeInTheDocument();
  });
  it("flags a connector step that is not connected", async () => {
    vi.spyOn(api.connections, "list").mockResolvedValue([]);
    view({ kzType: "connector.action", name: "Post", config: { connector: "slack", action: "post_message", input: { channel: "#ops" } } });
    expect(await screen.findByRole("note")).toHaveTextContent("Not connected to Slack");
    expect(screen.getByText(/Send · Slack · #ops/)).toBeInTheDocument();
  });
});
