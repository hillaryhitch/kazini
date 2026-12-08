import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import { CandidateCard } from "@/components/kz/candidate-card";
import { IMPORT_SOURCES, ImportAgentDialog, buildImportRequest, validateImport } from "@/components/kz/import-agent";
import type { AgentTemplate, ImportedAgent } from "@/lib/types";
import { TEMPLATES } from "@/lib/mock/fixtures";
import { renderWith } from "./utils";

afterEach(() => { vi.restoreAllMocks(); });

const draft = (over: Partial<ImportedAgent> = {}): ImportedAgent => ({
  id: "imp1", name: "Imported webhook agent", title: "Imported agent", summary: "", skills: [], hourlyRateKes: 0, category: "operations", risk: "high", dataAccess: [], published: false, kind: "imported",
  evalScore: null, createdAt: new Date().toISOString(), hires: 0, source: { type: "webhook", config: { url: "https://hooks.example.com/a" }, test: null, host: "hooks.example.com" }, credential: null, ...over,
});

describe("import request building", () => {
  it("offers every source in the brief, plus a manifest", () => {
    expect(IMPORT_SOURCES.map((s) => s.type)).toEqual(["a2a", "mcp", "openai", "webhook", "agentcore", "copilot-studio", "vertex", "agentspace", "manifest"]);
  });
  it("splits source fields from credential fields and drops empties", () => {
    expect(buildImportRequest("webhook", { url: " https://hooks.example.com/a ", token: "t0k", signingSecret: "" })).toEqual({ kind: "source", body: { source: { type: "webhook", url: "https://hooks.example.com/a" }, credential: { token: "t0k" } } });
    expect(buildImportRequest("manifest", { manifest: "name: x" })).toEqual({ kind: "manifest", body: { manifest: "name: x" } });
    expect(buildImportRequest("copilot-studio", { directLineSecret: "s3" })).toEqual({ kind: "source", body: { source: { type: "copilot-studio" }, credential: { directLineSecret: "s3" } } });
  });
  it("validates addresses and required secrets", () => {
    expect(validateImport("a2a", {})).toHaveProperty("cardUrl");
    expect(validateImport("a2a", { cardUrl: "ftp://x.example.com" })).toHaveProperty("cardUrl");
    expect(validateImport("a2a", { cardUrl: "https://user:pw@x.example.com/c" }).cardUrl).toMatch(/Remove the username/);
    expect(validateImport("a2a", { cardUrl: "https://x.example.com/c" })).toEqual({});
    expect(validateImport("agentcore", { agentRuntimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/a" })).toHaveProperty("accessKeyId");
    expect(validateImport("copilot-studio", {})).toHaveProperty("tokenEndpoint");
    expect(validateImport("vertex", { resource: "projects/p/locations/l/reasoningEngines/1" })).toHaveProperty("serviceAccountJson");
    expect(validateImport("agentspace", { engine: "projects/p/locations/global/collections/c/engines/e" })).toHaveProperty("serviceAccountJson");
    expect(validateImport("agentspace", { engine: "projects/p/locations/global/collections/c/engines/e", accessToken: "t" })).toEqual({});
    expect(validateImport("manifest", {})).toHaveProperty("manifest");
  });
});

describe("import dialog", () => {
  it("walks source -> test -> details -> publish and shows evaluation pending", async () => {
    const user = userEvent.setup();
    const created = draft();
    const tested = draft({ source: { ...created.source!, test: { at: "now", ok: true, described: { protocol: "webhook", name: "hooks.example.com", description: "Reachable.", skills: ["invoices"], details: {} } } } });
    const create = vi.spyOn(api.imports, "create").mockResolvedValue(created);
    const test = vi.spyOn(api.imports, "test").mockResolvedValue(tested.source!.test!);
    const update = vi.spyOn(api.imports, "update").mockResolvedValue({ ...tested, name: "Finance Pro", title: "Collections", hourlyRateKes: 800, risk: "high" });
    const publish = vi.spyOn(api.imports, "publish").mockResolvedValue({ ...tested, name: "Finance Pro", published: true });
    const onClose = vi.fn();
    renderWith(<ImportAgentDialog onClose={onClose} />, "admin");

    await user.click(screen.getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: "HTTP webhook" }));
    await user.type(screen.getByLabelText("Webhook URL"), "https://hooks.example.com/a");
    await user.type(screen.getByLabelText(/Bearer token/), "tok-123");
    await user.click(screen.getByRole("button", { name: "Import and test" }));
    await waitFor(() => expect(create).toHaveBeenCalledWith({ source: { type: "webhook", url: "https://hooks.example.com/a" }, credential: { token: "tok-123" } }));
    await waitFor(() => expect(test).toHaveBeenCalledWith("imp1"));
    expect(await screen.findByText(/Connected: hooks.example.com/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Finance Pro");
    await user.type(screen.getByLabelText("Role"), "Collections");
    await user.clear(screen.getByLabelText(/Hourly rate/));
    await user.type(screen.getByLabelText(/Hourly rate/), "800");
    await user.click(screen.getByRole("button", { name: "Save and continue" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith("imp1", expect.objectContaining({ name: "Finance Pro", title: "Collections", hourlyRateKes: 800, risk: "high", dataAccess: [] })));
    expect(await screen.findByText("Pending")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Publish to the catalogue" }));
    await waitFor(() => expect(publish).toHaveBeenCalledWith("imp1"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("a failed test blocks continuing and shows the reason", async () => {
    const failed = draft({ source: { type: "webhook", config: { url: "https://x.example.com" }, test: { at: "now", ok: false, error: "Could not reach that address" }, host: "x.example.com" } });
    renderWith(<ImportAgentDialog resume={failed} onClose={() => undefined} />, "admin");
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Could not reach that address")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });
});

describe("catalogue", () => {
  it("an imported agent shows an Imported tag and evaluation pending instead of a score", () => {
    const t = { ...TEMPLATES[0]!, evalScore: null, evalReport: null, kind: "imported", imported: { type: "webhook", host: "hooks.example.com", tested: true } } as unknown as AgentTemplate;
    renderWith(<CandidateCard t={t} />, "admin");
    expect(screen.getByText("Imported")).toBeInTheDocument();
    expect(screen.getByText("Evaluation pending")).toBeInTheDocument();
    expect(screen.queryByText("eval score")).not.toBeInTheDocument();
  });
});
