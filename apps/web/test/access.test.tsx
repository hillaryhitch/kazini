import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { stripFinancial } from "@kazini/shared";
import { NAV, NAV_PLATFORM, visibleNav } from "@/components/shell/sidebar";
import { CandidateCard } from "@/components/kz/candidate-card";
import { RequestAgentDialog } from "@/components/kz/hire-requests";
import { RunsTable } from "@/components/kz/runs-table";
import type { AgentTemplate, Run } from "@/lib/types";
import { makeMe, renderWith } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));

const tpl: AgentTemplate = {
  id: "511a12d7-33bc-5193-a457-593502039ea1", orgId: null, name: "Atlas", title: "Research Analyst", avatar: null, summary: "Research briefs",
  skills: ["desk research"], systemPrompt: "", defaultTools: [], hourlyRateKes: 1850, model: "m", category: "research", evalScore: 92, evalReport: null, version: 1, published: true,
};
const run: Run = {
  id: "r1", kind: "agent", refId: "h1", refName: "Atlas", taskId: null, taskTitle: "Brief", parentRunId: null, status: "succeeded", input: {}, output: null, error: null,
  startedAt: null, finishedAt: null, activeSeconds: 600, costUsd: 0.42, chargeKes: 310, inputTokens: 1, outputTokens: 1, createdAt: "2026-11-01T00:00:00Z",
};

describe("access separation in the web", () => {
  const labels = (role: Parameters<typeof makeMe>[0]) => visibleNav([...NAV, ...NAV_PLATFORM], makeMe(role)).map((n) => n.label);

  it("hides Billing from managers, members and viewers and shows members their requests", () => {
    expect(labels("owner")).toEqual(expect.arrayContaining(["Billing", "Hire talent"]));
    expect(labels("owner")).not.toContain("My requests");
    for (const r of ["manager", "member", "viewer"] as const) expect(labels(r)).not.toContain("Billing");
    expect(labels("member")).toEqual(expect.arrayContaining(["My requests", "Find talent"]));
    expect(labels("viewer")).not.toContain("My requests");
  });

  it("shows members 'Request this agent' and no hourly rate on catalogue cards", () => {
    const { unmount } = renderWith(<CandidateCard t={tpl} />, "member");
    expect(screen.getByRole("button", { name: "Request this agent" })).toBeInTheDocument();
    expect(screen.queryByText(/KES/)).not.toBeInTheDocument();
    unmount();
    renderWith(<CandidateCard t={tpl} />, "admin");
    expect(screen.queryByRole("button", { name: "Request this agent" })).not.toBeInTheDocument();
    expect(screen.getByText(/KES/)).toBeInTheDocument();
  });

  it("drops model cost and charge columns for non-admins", () => {
    const { unmount } = renderWith(<RunsTable runs={[run]} />, "member");
    expect(screen.queryByText("Charge")).not.toBeInTheDocument();
    expect(screen.queryByText("Model cost")).not.toBeInTheDocument();
    unmount();
    renderWith(<RunsTable runs={[run]} />, "owner");
    expect(screen.getByText("Charge")).toBeInTheDocument();
  });

  it("validates the request form before sending", async () => {
    const user = userEvent.setup();
    renderWith(<RequestAgentDialog open onOpenChange={() => {}} target={{ templateId: tpl.id, name: "Atlas", title: "Research Analyst" }} />, "member");
    await user.clear(screen.getByLabelText("Hours per month"));
    await user.type(screen.getByLabelText("Hours per month"), "0");
    await user.click(screen.getByRole("button", { name: "Send request" }));
    expect(await screen.findByText(/at least 10 characters/)).toBeInTheDocument();
    expect(screen.getByText(/Between 1 and 744/)).toBeInTheDocument();
  });

  it("strips the same financial fields the api strips", () => {
    expect(stripFinancial({ budgetHours: 8, budgetCapKes: 6000, spend30dKes: 1, savings30dKes: 2, humanEquivalentKes: 3, costUsd: 1, markupPct: 5, invoices: [], usage: { myRuns30d: 1 }, graph: { nodes: [{ config: { priceKes: 1 } }] } }))
      .toEqual({ budgetHours: 8, usage: { myRuns30d: 1 }, graph: { nodes: [{ config: { priceKes: 1 } }] } });
  });
});
