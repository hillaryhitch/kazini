import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import { GATEWAY_KEYS, GATEWAY_USAGE, LEARNING_PLAN, LESSON_TURNS, MARKET_MAP, SIMULATION } from "@/lib/mock/fixtures";
import { MarketMapView, SimulationView, LearningPlanView } from "@/components/kz/artifacts";
import { ConnectIdePanel, snippets } from "@/components/kz/ide-panel";
import { LearnerMode } from "@/components/kz/learner";
import type { Artifact, HireDetail } from "@/lib/types";
import { renderWith } from "./utils";

const endpoints = { anthropic: "https://kz.example/gateway/anthropic", openai: "https://kz.example/gateway/openai/v1", base: "https://kz.example" };

describe("market map viewer", () => {
  it("draws every company and gives every grid cell a source and a retrieval date", async () => {
    const user = userEvent.setup();
    renderWith(<MarketMapView map={MARKET_MAP} />);
    expect(screen.getByRole("img", { name: /Market map of/ })).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: /Company grid/ }));
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows).toHaveLength(MARKET_MAP.companies.length);
    for (const row of rows) {
      const links = within(row).getAllByRole("link");
      // company link plus one source link per cell
      expect(links.length).toBeGreaterThanOrEqual(6);
      expect(within(row).getAllByText(/\d{4}-\d{2}-\d{2}/).length).toBeGreaterThanOrEqual(5);
    }
  });
});

describe("simulation viewer", () => {
  it("says it is not a forecast and separates data from assumptions", () => {
    renderWith(<SimulationView model={SIMULATION} />);
    expect(screen.getByText(/not a forecast/i)).toBeInTheDocument();
    expect(screen.getAllByText("Assumption").length).toBeGreaterThan(0);
    expect(screen.getByText(/Model and inputs/)).toBeInTheDocument();
  });
});

describe("learning plan viewer", () => {
  it("shows module status and mastery", () => {
    renderWith(<LearningPlanView plan={LEARNING_PLAN} />);
    expect(screen.getAllByRole("listitem").length).toBeGreaterThanOrEqual(LEARNING_PLAN.modules.length);
    expect(screen.getAllByRole("meter").length).toBeGreaterThanOrEqual(LEARNING_PLAN.modules.length);
  });
});

describe("Connect your IDE panel", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it("shows a new key once and never again after it is dismissed", async () => {
    const user = userEvent.setup();
    const secret = "kzk_TESTSECRETTESTSECRETTESTSECRETTESTSECRET0";
    vi.spyOn(api.gateway, "keys").mockResolvedValue({ keys: GATEWAY_KEYS, usage: GATEWAY_USAGE, endpoints });
    vi.spyOn(api.gateway, "create").mockResolvedValue({ key: secret, gatewayKey: GATEWAY_KEYS[0]!, endpoints });
    renderWith(<ConnectIdePanel hireId={GATEWAY_KEYS[0]!.hireId} agentName="Coder" />);
    await screen.findByText("Laptop (VS Code)");
    expect(screen.queryByText(secret)).not.toBeInTheDocument();
    await user.click(screen.getByTestId("create-key"));
    await user.click(screen.getByRole("button", { name: "Create key" }));
    expect(await screen.findByTestId("new-key")).toHaveTextContent(secret);
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "I have saved it" }));
    await waitFor(() => expect(screen.queryByText(secret)).not.toBeInTheDocument());
  });
  it("snippets use the documented variables and never contain a real key when given a placeholder", () => {
    const s = snippets(endpoints, "YOUR_KEY");
    expect(s.claude).toContain('ANTHROPIC_BASE_URL="https://kz.example/gateway/anthropic"');
    expect(s.claude).toContain('ANTHROPIC_AUTH_TOKEN="YOUR_KEY"');
    expect(s.openai).toContain("OPENAI_BASE_URL");
    expect(s.vscode).toContain("openAiBaseUrl");
    expect(Object.values(s).join("\n")).not.toMatch(/kzk_/);
  });
});

describe("learner mode", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const hire = { id: "h-mentor", displayName: "Teacher" } as unknown as HireDetail;
  const lesson = (i: number, turn: unknown): Artifact => ({ id: `a${i}`, runId: `r${i}`, hireId: "h-mentor", kind: "lesson", name: `lesson ${i}`, version: 1, createdAt: new Date(Date.now() - (10 - i) * 60_000).toISOString(), content: JSON.stringify(turn) });
  it("renders the lesson, holds Submit until every question is answered, then sends the answers as a learner event", async () => {
    const user = userEvent.setup();
    const quizTurn = LESSON_TURNS.find((t) => t.questions?.length)!;
    vi.spyOn(api.artifacts, "forHire").mockImplementation(async (_id, kind) => (kind === "lesson" ? [lesson(1, quizTurn)] : []));
    const assign = vi.spyOn(api.hires, "assign").mockResolvedValue({ taskId: "t1", runId: "r1" });
    renderWith(<LearnerMode hire={hire} />);
    const card = await screen.findByTestId("quiz-card");
    const submit = within(card).getByRole("button", { name: /Submit answers/ });
    expect(submit).toBeDisabled();
    for (const q of quizTurn.questions!) await user.click(within(card).getAllByRole("radio").find((r) => (r as HTMLInputElement).name === q.id)!);
    expect(submit).toBeEnabled();
    await user.click(submit);
    await waitFor(() => expect(assign).toHaveBeenCalled());
    const body = assign.mock.calls[0]![1] as { input: Record<string, unknown> };
    expect(body.input).toMatchObject({ mode: "learner", event: "answer" });
    expect((body.input.answers as unknown[]).length).toBe(quizTurn.questions!.length);
  });
  it("offers the start form when there is nothing yet", async () => {
    vi.spyOn(api.artifacts, "forHire").mockResolvedValue([]);
    renderWith(<LearnerMode hire={hire} />);
    expect(await screen.findByTestId("learner-start")).toBeInTheDocument();
  });
});
