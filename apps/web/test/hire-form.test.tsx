import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CreateHireInput } from "@kazini/shared";
import { HireForm } from "@/components/kz/hire-form";
import type { AgentTemplate, Connector } from "@/lib/types";
import { renderWith } from "./utils";

const template: AgentTemplate = {
  id: "511a12d7-33bc-5193-a457-593502039ea1", orgId: null, name: "Atlas", title: "Research Analyst", avatar: null, summary: "Research briefs",
  skills: ["desk research"], systemPrompt: "", defaultTools: [{ connector: "web-search", action: "search" }, { connector: "slack", action: "post_message" }],
  hourlyRateKes: 433, model: "claude-sonnet-5-5", category: "research", evalScore: 91.5, evalReport: null, version: 1, published: true,
};
const connectors: Connector[] = [
  { key: "web-search", name: "Web search", category: "Web", description: "", auth: { type: "none", fields: [] }, actions: [{ key: "search", name: "Search", description: "", risk: "low", inputSchema: {} }] },
  { key: "slack", name: "Slack", category: "Communication", description: "", auth: { type: "bearer", fields: [] }, actions: [{ key: "post_message", name: "Post message", description: "", risk: "high", inputSchema: {} }] },
];

function setup(canAutoApprove = false) {
  const onSubmit = vi.fn();
  renderWith(<><HireForm template={template} connectors={connectors} credentials={[]} canAutoApprove={canAutoApprove} onSubmit={onSubmit} /><button type="submit" form="hire-form">Hire</button></>);
  return { onSubmit, user: userEvent.setup() };
}

describe("hire dialog validation", () => {
  it("requires a budget above zero", async () => {
    const { onSubmit, user } = setup();
    await user.click(screen.getByRole("button", { name: "Hire" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/budget/i);
    await user.type(screen.getByLabelText(/Budget cap/), "0");
    await user.click(screen.getByRole("button", { name: "Hire" }));
    expect(await screen.findByText("Set a budget above zero")).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("rejects budgets over the platform cap", async () => {
    const { onSubmit, user } = setup();
    await user.type(screen.getByLabelText(/Budget cap/), "20000000");
    await user.click(screen.getByRole("button", { name: "Hire" }));
    expect(await screen.findByText(/need a platform admin/)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("submits a payload that satisfies the shared CreateHireInput, with only enabled grants", async () => {
    const { onSubmit, user } = setup();
    await user.type(screen.getByLabelText(/Budget cap/), "5000");
    await user.click(screen.getByRole("checkbox", { name: /Post message in Slack/ }));
    await user.click(screen.getByRole("button", { name: "Hire" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const input = onSubmit.mock.calls[0]![0];
    expect(CreateHireInput.safeParse(input).success).toBe(true);
    expect(input).toMatchObject({ templateId: template.id, budgetCapKes: 5000, autoApprove: false, toolGrants: [{ connector: "web-search", action: "search" }] });
  });

  it("never sends autoApprove for roles that can't set it", async () => {
    const { onSubmit, user } = setup(false);
    await user.type(screen.getByLabelText(/Budget cap/), "100");
    await user.click(screen.getByRole("button", { name: "Hire" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]![0].autoApprove).toBe(false);
  });
});
