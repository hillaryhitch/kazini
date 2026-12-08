import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CreateHireInput, HARNESS_HELP } from "@kazini/shared";
import { HarnessTag } from "@/components/kz/harness-tag";
import { HireForm } from "@/components/kz/hire-form";
import { AgentSettingsTab } from "@/components/kz/agent-settings";
import { adaptHire, adaptRunDetail, emptyDirectory, toHarness } from "@/lib/adapters";
import { api } from "@/lib/api";
import { mockRequest } from "@/lib/mock/server";
import type { AgentTemplate, Connector } from "@/lib/types";
import { renderWith } from "./utils";

const base: AgentTemplate = {
  id: "511a12d7-33bc-5193-a457-593502039ea1", orgId: null, name: "Data Analyst", title: "Data Analyst", avatar: null, summary: "Tables and charts",
  skills: [], systemPrompt: "", defaultTools: [], hourlyRateKes: 433, model: "claude-sonnet-5-5", category: "data", evalScore: 90, evalReport: null, version: 1, published: true, harness: "opencode",
};
const connectors: Connector[] = [];

function setup(over: Partial<AgentTemplate> = {}, props: { strongModels?: string[]; handsfreeEnabled?: boolean } = {}) {
  const onSubmit = vi.fn();
  renderWith(<><HireForm template={{ ...base, ...over }} connectors={connectors} credentials={[]} canAutoApprove={false} onSubmit={onSubmit} {...props} /><button type="submit" form="hire-form">Hire</button></>);
  return { onSubmit, user: userEvent.setup() };
}

describe("Handsfree tag", () => {
  it("shows 'Runs on Handsfree' and 'Runs on OpenCode' next to each other's rules, nothing for native or unknown", () => {
    const { rerender } = render2(<HarnessTag harness="handsfree" />);
    expect(screen.getByText("Runs on Handsfree")).toBeInTheDocument();
    rerender(<HarnessTag harness="opencode" />);
    expect(screen.getByText("Runs on OpenCode")).toBeInTheDocument();
    rerender(<HarnessTag harness="native" />);
    expect(screen.queryByTestId("harness-tag")).toBeNull();
    rerender(<HarnessTag harness="bash" />);
    expect(screen.queryByTestId("harness-tag")).toBeNull();
  });
  it("is black and white: the outline tone, no colour tone classes", () => {
    render2(<HarnessTag harness="handsfree" />);
    expect(screen.getByTestId("harness-tag").className).not.toMatch(/info|accent|success|warning|danger/);
  });
});

import { render } from "@testing-library/react";
const render2 = (ui: React.ReactElement) => render(ui);

describe("adapters", () => {
  it("maps the harness for hires (own choice over the template's) and runs", () => {
    expect(toHarness("handsfree")).toBe("handsfree");
    expect(toHarness("whatever")).toBe("native");
    const hire = adaptHire({ id: "h", orgId: "o", templateId: base.id, harness: "handsfree", harnessOverride: "handsfree", displayName: "A", status: "active", budgetCapKes: 1, spentKes: 0, activeSeconds: 0, hourlyRateKes: 1, template: { name: "A", title: "A", harness: "opencode", model: "m" } }, emptyDirectory());
    expect(hire).toMatchObject({ harness: "handsfree", harnessOverride: "handsfree", template: { harness: "handsfree", model: "m" } });
    expect(adaptHire({ id: "h", orgId: "o", templateId: base.id, displayName: "A", status: "active", budgetCapKes: 1, spentKes: 0, activeSeconds: 0, hourlyRateKes: 1, template: { name: "A", title: "A", harness: "opencode" } }, emptyDirectory()).harness).toBe("opencode");
    expect(adaptRunDetail({ run: { id: "r", kind: "agent", refId: "h", status: "success", createdAt: "x" }, harness: "handsfree", events: [] }, emptyDirectory()).harness).toBe("handsfree");
  });
});

describe("hire flow: harness selector", () => {
  it("defaults to OpenCode, shows the help text, and the payload carries it", async () => {
    const { onSubmit, user } = setup();
    expect(screen.getByText(HARNESS_HELP)).toBeInTheDocument();
    expect(screen.getByTestId("harness-opencode")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("harness-handsfree")).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByTestId("harness-recommendation")).toBeNull();
    await user.type(screen.getByLabelText(/Budget cap/), "5000");
    await user.click(screen.getByRole("button", { name: "Hire" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ harness: "opencode" });
    expect(CreateHireInput.safeParse(onSubmit.mock.calls[0]![0]).success).toBe(true);
  });
  it("choosing Handsfree is what gets submitted", async () => {
    const { onSubmit, user } = setup();
    await user.click(screen.getByTestId("harness-handsfree"));
    expect(screen.getByTestId("harness-handsfree")).toHaveAttribute("aria-checked", "true");
    await user.type(screen.getByLabelText(/Budget cap/), "5000");
    await user.click(screen.getByRole("button", { name: "Hire" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].harness).toBe("handsfree");
  });
  it("a model on the admin's strong list pre-selects Handsfree and says so; the person can still keep OpenCode", async () => {
    const { onSubmit, user } = setup({}, { strongModels: ["claude-sonnet-5-5"] });
    expect(screen.getByTestId("harness-handsfree")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("harness-recommendation")).toHaveTextContent(/claude-sonnet-5-5 is on your list of strong models/);
    await user.click(screen.getByTestId("harness-opencode"));
    await user.type(screen.getByLabelText(/Budget cap/), "5000");
    await user.click(screen.getByRole("button", { name: "Hire" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].harness).toBe("opencode");
  });
  it("a model not on the list is never pre-selected", () => {
    setup({}, { strongModels: ["some-other-model"] });
    expect(screen.getByTestId("harness-opencode")).toHaveAttribute("aria-checked", "true");
  });
  it("native agents have no selector and send no harness", async () => {
    const { onSubmit, user } = setup({ harness: "native" });
    expect(screen.queryByTestId("harness-handsfree")).toBeNull();
    await user.type(screen.getByLabelText(/Budget cap/), "5000");
    await user.click(screen.getByRole("button", { name: "Hire" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty("harness");
  });
  it("says when Handsfree is switched off on the server (runs fall back to OpenCode)", async () => {
    const { user } = setup({}, { handsfreeEnabled: false });
    expect(screen.queryByTestId("harness-disabled-note")).toBeNull();
    await user.click(screen.getByTestId("harness-handsfree"));
    expect(screen.getByTestId("harness-disabled-note")).toHaveTextContent(/runs use OpenCode/);
  });
});

describe("mock API mirrors the real one", () => {
  beforeAll(() => { localStorage.setItem("kz_mock_auth", "1"); vi.useFakeTimers({ shouldAdvanceTime: true }); });
  it("hire with a harness choice persists it, patch switches it, native refuses, strong models list round-trips", async () => {
    const cat = (await mockRequest("GET", "/api/v1/catalog/agents")) as { items: Array<{ id: string; harness: string }> };
    const oc = cat.items.find((t) => t.harness === "opencode")!;
    const nat = cat.items.find((t) => t.harness === "native")!;
    const h = (await mockRequest("POST", "/api/v1/hires", { templateId: oc.id, budgetCapKes: 1000, harness: "handsfree" })) as { id: string; harness: string };
    expect(h.harness).toBe("handsfree");
    const got = (await mockRequest("GET", `/api/v1/hires/${h.id}`)) as { harness: string };
    expect(got.harness).toBe("handsfree");
    await mockRequest("PATCH", `/api/v1/hires/${h.id}`, { harness: "opencode" });
    expect(((await mockRequest("GET", `/api/v1/hires/${h.id}`)) as { harness: string }).harness).toBe("opencode");
    await expect(mockRequest("POST", "/api/v1/hires", { templateId: nat.id, budgetCapKes: 1000, harness: "handsfree" })).rejects.toMatchObject({ status: 400 });
    expect(((await mockRequest("GET", "/api/v1/harnesses")) as { strongModelsConfigured: boolean }).strongModelsConfigured).toBe(false);
    await mockRequest("PATCH", "/api/v1/orgs/current", { settings: { harness: { strongModels: ["x-model"] } } });
    expect(await mockRequest("GET", "/api/v1/harnesses")).toMatchObject({ strongModels: ["x-model"], strongModelsConfigured: true });
  });
});

describe("admin agent settings", () => {
  it("lists the strong models and saves a new list; read-only for members without org.manage", async () => {
    const user = userEvent.setup();
    let models = ["claude-sonnet-5-5", "gpt-6-sol"];
    let configured = false;
    vi.spyOn(api.harnesses, "list").mockImplementation(async () => ({ items: [{ id: "opencode", label: "OpenCode", default: true, enabled: true }, { id: "handsfree", label: "Handsfree", default: false, enabled: true }], strongModels: models, strongModelsConfigured: configured }));
    const save = vi.spyOn(api.harnesses, "setStrongModels").mockImplementation(async (m) => { models = m; configured = true; return {} as never; });
    const { unmount } = renderWith(<AgentSettingsTab />, "owner");
    const box = await screen.findByRole("textbox");
    expect(box).toHaveValue("claude-sonnet-5-5\ngpt-6-sol");
    expect(screen.getByText(HARNESS_HELP)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled(); // nothing changed yet
    await user.clear(box);
    await user.type(box, "alpha-model{enter}beta-model, alpha-model");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(["alpha-model", "beta-model"])); // de-duplicated, trimmed
    unmount();
    renderWith(<AgentSettingsTab />, "viewer");
    expect(await screen.findByRole("textbox")).toBeDisabled();
  });
});
