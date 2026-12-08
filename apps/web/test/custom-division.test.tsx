import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CustomDivisionForm, blankMember, buildInput, estimate, validateDivision } from "@/components/kz/custom-division";
import { UsageByAgent } from "@/components/kz/usage-by-agent";
import { adaptBilling, adaptRunDetail } from "@/lib/adapters";
import type { AgentTemplate, Hire } from "@/lib/types";
import { renderWith } from "./utils";

const tpl = (id: string, name: string, rate: number) => ({ id, name, hourlyRateKes: rate, category: "research" }) as unknown as AgentTemplate;
const TEMPLATES = [tpl("t1", "Research Analyst", 400), tpl("t2", "Writer", 300)];
const hire = (id: string, rate: number, divisionId: string | null = null) => ({ id, displayName: `Hire ${id}`, status: "active", divisionId, template: { id: "t1", title: "Analyst", category: "research", hourlyRateKes: rate } }) as unknown as Hire;

describe("custom division logic", () => {
  const lead = { ...blankMember("lead"), templateId: "t1" };
  const spec = { ...blankMember("s1"), templateId: "t2", hours: "10", displayName: " Sam " };
  it("validates name, goal, specialists and duplicates", () => {
    expect(validateDivision("", "g", lead, [spec])).toMatch(/name/);
    expect(validateDivision("n", "", lead, [spec])).toMatch(/achieve/);
    expect(validateDivision("n", "g", lead, [])).toMatch(/specialist/);
    expect(validateDivision("n", "g", { ...lead, templateId: "" }, [spec])).toMatch(/Pick an agent/);
    expect(validateDivision("n", "g", lead, [{ ...spec, hours: "0" }])).toMatch(/Hours/);
    const a = { ...blankMember("a", "existing"), hireId: "h1" };
    expect(validateDivision("n", "g", a, [{ ...a, id: "b" }])).toMatch(/only appear once/);
    expect(validateDivision("n", "g", lead, [spec])).toBeNull();
  });
  it("builds the request with the 20 h default for new hires", () => {
    const body = buildInput(" Team ", " Goal ", lead, [spec, { ...blankMember("s2", "existing"), hireId: "h9", responsibilities: " QA " }]);
    expect(body).toEqual({ name: "Team", goal: "Goal", lead: { templateId: "t1", hours: 20 }, specialists: [{ templateId: "t2", displayName: "Sam", hours: 10 }, { hireId: "h9", responsibilities: "QA" }] });
  });
  it("sums each agent's own rate, and budgets only new hires", () => {
    const e = estimate([lead, spec, { ...blankMember("s2", "existing"), hireId: "h9" }], [hire("h9", 500)], TEMPLATES);
    expect(e).toEqual({ hourly: 400 + 300 + 500, newHires: 2, newHireBudget: 400 * 20 + 300 * 10 });
  });
});

describe("custom division form", () => {
  it("shows an error and does not submit until the form is valid", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    renderWith(<CustomDivisionForm hires={[hire("h1", 450)]} templates={TEMPLATES} canHire money submitting={false} onSubmit={onSubmit} />);
    await user.click(screen.getByRole("button", { name: /build division/i }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect((await screen.findAllByRole("alert")).map((a) => a.textContent).join(" ")).toMatch(/name/i);
  });
  it("offers only already-hired agents when the role cannot hire, and hides rates without money access", () => {
    renderWith(<CustomDivisionForm hires={[hire("h1", 450)]} templates={TEMPLATES} canHire={false} money={false} submitting={false} onSubmit={() => {}} />);
    expect(screen.queryByRole("radio", { name: "Hire new" })).toBeNull();
    expect(screen.queryByText(/Combined rate/)).toBeNull();
  });
});

describe("usage by agent", () => {
  const usage = { byAgent: [{ hireId: "a", displayName: "Amina", role: "Analyst", activeMinutes: 12.5, calls: 3, hourlyRateKes: 400, chargeKes: 100 }, { hireId: "b", displayName: "Brian", role: "Writer", activeMinutes: 6, calls: 1, hourlyRateKes: 300, chargeKes: 36 }], totalActiveMinutes: 18.5, totalChargeKes: 136 };
  it("shows minutes per agent, the total and money for admins", () => {
    renderWith(<UsageByAgent usage={usage} money />);
    expect(screen.getByText("Amina")).toBeInTheDocument();
    expect(screen.getByTestId("usage-total")).toHaveTextContent(/18\.5 min/);
    expect(screen.getByTestId("usage-total")).toHaveTextContent(/136/);
  });
  it("hides money for roles without benefits.view", () => {
    renderWith(<UsageByAgent usage={{ ...usage, totalChargeKes: undefined, byAgent: usage.byAgent.map((a) => ({ ...a, chargeKes: undefined, hourlyRateKes: undefined })) }} money={false} />);
    expect(screen.getByTestId("usage-total")).toHaveTextContent(/18\.5 min/);
    expect(screen.getByTestId("usage-total").textContent).not.toMatch(/KES|136/);
  });
});

describe("adapters keep per-agent usage", () => {
  it("passes run usage and division members through", () => {
    const r = adaptRunDetail({ run: { id: "r", kind: "division", status: "completed" }, events: [], usage: { byAgent: [{ hireId: "a", displayName: "A", activeMinutes: 2, calls: 1 }], totalActiveMinutes: 2 } }, { hires: new Map(), divisions: new Map(), workflows: new Map(), templates: new Map(), members: new Map() } as never);
    expect(r.usage?.byAgent[0]).toMatchObject({ displayName: "A", activeMinutes: 2 });
    expect(r.usage?.totalChargeKes).toBeUndefined();
    const b = adaptBilling({ period: { from: "2026-11-01", to: "2026-11-30" }, totals: {}, byHire: [], byWorkflow: [], daily: [], byDivision: [{ divisionId: "d", name: "D", chargeKes: 10, activeMinutes: 5, members: [{ hireId: "a", displayName: "A", hourlyRateKes: 400, chargeKes: 10, activeMinutes: 5 }] }] });
    expect(b.byDivision[0]!.members).toEqual([{ hireId: "a", displayName: "A", hourlyRateKes: 400, chargeKes: 10, activeMinutes: 5 }]);
  });
});
