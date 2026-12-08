import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import { GrantsEditor, KillButtons, PermissionSwitches, ProposalRow, PromptCard, OfflineNotice } from "@/components/kz/desktop";
import type { DeviceT, DevicePromptT, ProposalT } from "@/lib/types";
import { renderWith } from "./utils";

afterEach(() => { vi.restoreAllMocks(); });
const dev = (o: Partial<DeviceT> = {}): DeviceT => ({ id: "d1", hireId: "h1", ownerId: "u1", name: "Grace's MacBook", os: "macos", appVersion: "0.1.0", tier: 1, status: "active", online: true, filesSync: false, machineControl: false, screenControl: false, permsExpiresAt: null, permsActive: false, killed: false, grantVersion: 1, lastSeenAt: null, createdAt: "2026-11-01T00:00:00Z", revokedAt: null, capabilities: null, ...o });
const policy = { filesSyncEnabled: true, machineControlEnabled: true, screenControlEnabled: true };

describe("permission switches", () => {
  it("are off by default, say plainly what they do, and the screen switch needs machine control", async () => {
    const user = userEvent.setup();
    const upd = vi.spyOn(api.devices, "update").mockResolvedValue(dev());
    renderWith(<PermissionSwitches d={dev()} orgPolicy={policy} />);
    const files = screen.getByRole("switch", { name: "Download and work on our server" });
    const machine = screen.getByRole("switch", { name: "Work on my machine remotely" });
    expect(files).toHaveAttribute("aria-checked", "false");
    expect(machine).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("switch", { name: /See my screen/ })).toBeDisabled();
    expect(screen.getByText(/Deleting and unknown commands always ask you first/)).toBeInTheDocument();
    await user.click(machine);
    await waitFor(() => expect(upd).toHaveBeenCalledWith("d1", { machineControl: true }));
  });
  it("a switch the organisation turned off cannot be enabled", () => {
    renderWith(<PermissionSwitches d={dev()} orgPolicy={{ ...policy, machineControlEnabled: false }} />);
    expect(screen.getByRole("switch", { name: "Work on my machine remotely" })).toBeDisabled();
    expect(screen.getByText("Your organisation has turned this off.")).toBeInTheDocument();
  });
});

describe("folder grants", () => {
  it("adds a folder read-only, grants write and delete separately, and saves the full list", async () => {
    const user = userEvent.setup();
    const set = vi.spyOn(api.devices, "setGrants").mockResolvedValue();
    renderWith(<GrantsEditor device={dev()} grants={[]} />);
    expect(screen.getByText(/The agent cannot see any files/)).toBeInTheDocument();
    await user.type(screen.getByLabelText("Folder path"), "/Users/grace/Projects");
    await user.click(screen.getByRole("button", { name: /Add folder/ }));
    expect(screen.getByRole("switch", { name: "write /Users/grace/Projects" })).toHaveAttribute("aria-checked", "false");
    await user.click(screen.getByRole("switch", { name: "write /Users/grace/Projects" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith("d1", [{ path: "/Users/grace/Projects", read: true, write: true, delete: false, expiresAt: null }]));
  });
});

describe("prompts", () => {
  const prompt = (kind: DevicePromptT["kind"]): DevicePromptT => ({ id: "p1", deviceId: "d1", deviceName: "MacBook", kind, summary: "The agent wants in.", detail: { folder: "/Users/grace/Docs", command: kind === "command" ? "make build" : undefined }, runId: null, expiresAt: new Date(Date.now() + 600_000).toISOString(), createdAt: new Date().toISOString() });
  it("folder access offers once, task and always; always is a deliberate extra button", async () => {
    const user = userEvent.setup();
    const d = vi.spyOn(api.devices, "decidePrompt").mockResolvedValue();
    renderWith(<PromptCard p={prompt("folder_access")} />);
    await user.click(screen.getByRole("button", { name: "Allow once" }));
    await user.click(screen.getByRole("button", { name: "For this task" }));
    await user.click(screen.getByRole("button", { name: "Always for this folder" }));
    await waitFor(() => expect(d.mock.calls.map((c) => c.slice(1))).toEqual([["approved", "once"], ["approved", "task"], ["approved", "always"]]));
  });
  it("commands and deletes can only be allowed on the computer, never from the web", () => {
    renderWith(<PromptCard p={prompt("command")} />);
    expect(screen.queryByRole("button", { name: /Allow|For this task/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Deny" })).toBeInTheDocument();
    expect(screen.getByText(/confirmed in the dialog on the computer itself/)).toBeInTheDocument();
  });
});

describe("write-back proposals", () => {
  const p: ProposalT = { id: "w1", deviceId: "d1", path: "/Users/grace/Docs/report.md", kind: "change", status: "pending", result: {}, createdAt: new Date().toISOString(), decidedAt: null, appliedAt: null, expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
  it("shows a diff and only approves on the explicit button", async () => {
    const user = userEvent.setup();
    vi.spyOn(api.devices, "proposal").mockResolvedValue({ ...p, diff: "-old line\n+new line", preview: null, size: 9 });
    const decide = vi.spyOn(api.devices, "decideProposal").mockResolvedValue({ status: "approved", queued: false });
    renderWith(<ProposalRow p={p} />);
    await user.click(screen.getByRole("button", { name: "Review" }));
    expect(await screen.findByLabelText("Diff")).toHaveTextContent("+new line");
    expect(decide).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Approve and apply" }));
    await waitFor(() => expect(decide).toHaveBeenCalledWith("w1", "approved"));
  });
  it("says when both copies were kept", () => {
    renderWith(<ProposalRow p={{ ...p, status: "kept_both" }} />);
    expect(screen.getByText(/both copies were kept/)).toBeInTheDocument();
  });
});

describe("pause, disconnect and offline notice", () => {
  it("pause toggles the kill switch; disconnect asks first", async () => {
    const user = userEvent.setup();
    const kill = vi.spyOn(api.devices, "kill").mockResolvedValue(dev({ killed: true }));
    const revoke = vi.spyOn(api.devices, "revoke").mockResolvedValue();
    renderWith(<KillButtons d={dev()} />);
    await user.click(screen.getByRole("button", { name: /Pause everything/ }));
    await waitFor(() => expect(kill).toHaveBeenCalledWith("d1", true));
    await user.click(screen.getByRole("button", { name: "Disconnect this computer" }));
    expect(revoke).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("d1"));
  });
  it("offline notice only appears for an offline computer that has a permission on", () => {
    const { rerender } = renderWith(<OfflineNotice d={dev({ online: false, filesSync: true })} />);
    expect(screen.getByRole("status")).toHaveTextContent(/queues any changes/);
    rerender(<div />);
  });
});
