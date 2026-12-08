import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import { CONNECTIONS, TEMPLATES } from "@/lib/mock/fixtures";
import ConnectionsPage from "@/app/(app)/connections/page";
import { groupConnectors } from "@/lib/connection-groups";
import { NeedsSetupCard } from "@/components/kz/needs-setup";
import type { Connector } from "@/lib/types";
import { renderWith } from "./utils";

afterEach(() => { vi.restoreAllMocks(); });
const mk = (key: string, name: string, category: string): Connector => ({ key, name, category, description: `${name} connector`, icon: "", iconType: "emoji", auth: { type: "api_key", fields: [] }, actions: [] } as unknown as Connector);
const catalogue = [mk("gmail", "Gmail", "email"), mk("postgres", "PostgreSQL", "database"), mk("slack", "Slack", "communication"), mk("mpesa", "M-Pesa", "payments"), mk("llm", "LLM", "ai")];

describe("connections page", () => {
  it("groups connectors and leaves out categories that are not connections", () => {
    expect(groupConnectors(catalogue).map((g) => g.title)).toEqual(["Email", "Databases", "Messaging and calendar", "Payments"]);
  });
  it("shows connected and not connected, and lets a member disconnect their own but not an org-shared one they cannot remove", async () => {
    const user = userEvent.setup();
    vi.spyOn(api.connectors, "list").mockResolvedValue(catalogue);
    vi.spyOn(api.connections, "list").mockResolvedValue([
      { ...CONNECTIONS[0]!, removable: false }, { ...CONNECTIONS[2]!, connector: "slack", removable: true },
    ]);
    const remove = vi.spyOn(api.connections, "remove").mockResolvedValue({ ok: true });
    renderWith(<ConnectionsPage />, "member");
    const gmail = await screen.findByTestId("conn-gmail");
    expect(within(gmail).getByText("Connected")).toBeInTheDocument();
    expect(within(gmail).getByText(/Shared with everyone/)).toBeInTheDocument();
    expect(within(gmail).queryByRole("button", { name: /Disconnect/ })).not.toBeInTheDocument();
    expect(within(screen.getByTestId("conn-postgres")).getByText("Not connected")).toBeInTheDocument();
    await user.click(within(screen.getByTestId("conn-slack")).getByRole("button", { name: /Disconnect/ }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(CONNECTIONS[2]!.id));
  });
});

describe("needs setup checklist", () => {
  it("appears with the missing connection and disappears when satisfied", async () => {
    const setup = vi.spyOn(api.connections, "setup").mockResolvedValue({ needsSetup: true, items: [{ requirement: "gmail|outlook-mail|imap", alternatives: ["gmail", "outlook-mail", "imap"], satisfied: false, via: null, connector: null }] });
    const { unmount } = renderWith(<NeedsSetupCard hireId="h1" name="Email Manager" />);
    const card = await screen.findByTestId("needs-setup");
    expect(card).toHaveTextContent("gmail or outlook-mail or imap");
    expect(within(card).getByRole("link", { name: "Open Connections" })).toHaveAttribute("href", "/connections");
    unmount();
    setup.mockResolvedValue({ needsSetup: false, items: [] });
    renderWith(<NeedsSetupCard hireId="h1" name="Email Manager" />);
    await waitFor(() => expect(setup).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("needs-setup")).not.toBeInTheDocument();
  });
  it("the mock catalogue declares the email agent's requirement", () => {
    expect(TEMPLATES.find((t) => t.title === "Email Management Agent")!.requiredConnections).toEqual(["gmail|outlook-mail|imap"]);
  });
});
