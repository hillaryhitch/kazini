import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import { GATEWAY_KEYS } from "@/lib/mock/fixtures";
import { AllKeysTab, GatewayPolicyTab } from "@/components/kz/gateway-admin";
import type { Org } from "@/lib/types";
import { renderWith } from "./utils";

afterEach(() => { vi.restoreAllMocks(); });

describe("admin all API keys", () => {
  it("lists keys with hire and owner, never a full key, and revokes through the hire route", async () => {
    const user = userEvent.setup();
    const keys = GATEWAY_KEYS.map((k) => ({ ...k, hireName: "Coder", createdByName: "Demo Owner" }));
    vi.spyOn(api.gateway, "all").mockResolvedValue(keys);
    const revoke = vi.spyOn(api.gateway, "revoke").mockResolvedValue();
    renderWith(<AllKeysTab />);
    const table = await screen.findByTestId("all-keys");
    expect(within(table).getAllByText("Coder").length).toBe(keys.length);
    expect(within(table).getAllByText("Demo Owner").length).toBeGreaterThan(0);
    expect(table.textContent).not.toMatch(/kzk_[A-Za-z0-9_-]{30,}/);
    const active = keys.find((k) => k.status === "active")!;
    await user.click(screen.getByRole("button", { name: `Revoke ${active.prefix}` }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith(active.hireId, active.id));
  });
});

describe("gateway policy form", () => {
  it("saves allowed models, screening, max tokens and the default IP allowlist; rejects a bad token cap", async () => {
    const user = userEvent.setup();
    const org = { id: "o1", name: "Demo", slug: "demo", kind: "internal", markupPct: 0, currency: "KES", settings: { gateway: { screening: "off", maxTokens: 8192 } }, createdAt: "2026-11-01T00:00:00Z" } as unknown as Org;
    vi.spyOn(api.orgs, "current").mockResolvedValue(org);
    const update = vi.spyOn(api.orgs, "update").mockResolvedValue(org);
    renderWith(<GatewayPolicyTab />);
    await screen.findByTestId("gateway-policy");
    await user.type(screen.getByLabelText(/Allowed models/), "claude-sonnet-5-5, other-model");
    await user.click(screen.getByRole("radio", { name: "Redact" }));
    const max = screen.getByLabelText(/Max tokens/);
    await user.clear(max); await user.type(max, "0");
    expect(screen.getByRole("button", { name: "Save policy" })).toBeDisabled();
    await user.clear(max); await user.type(max, "4000");
    await user.type(screen.getByLabelText(/Default IP allowlist/), "203.0.113.0/24");
    await user.click(screen.getByRole("button", { name: "Save policy" }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect((update.mock.calls[0]![0] as { settings: { gateway: unknown } }).settings.gateway).toEqual({
      allowedModels: ["claude-sonnet-5-5", "other-model"], screening: "redact", maxTokens: 4000, defaultIpAllowlist: ["203.0.113.0/24"],
    });
  });
});
