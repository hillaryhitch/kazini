import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import DevicesPage from "@/app/(app)/devices/page";
import { renderWith } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => "/devices", useSearchParams: () => new URLSearchParams() }));
afterEach(() => { vi.restoreAllMocks(); });

describe("devices page: transfer limits in the organisation policy", () => {
  it("lets an admin set upload and download limits and saves them with the policy", async () => {
    const policy = { filesSyncEnabled: true, machineControlEnabled: true, screenControlEnabled: true, allowedFolders: [], requireApprovalForWrites: false, retentionDays: 30, maxFileMb: 10, deviceUploadKbps: 0, orgDailyUploadMb: 0 };
    vi.spyOn(api.devices, "list").mockResolvedValue([]);
    vi.spyOn(api.devices, "prompts").mockResolvedValue([]);
    vi.spyOn(api.devices, "proposals").mockResolvedValue([]);
    vi.spyOn(api.devices, "notifications").mockResolvedValue({ unread: 0, notifications: [] });
    vi.spyOn(api.devices, "admin").mockResolvedValue({ policy, devices: [] });
    vi.spyOn(api.notifications, "prefs").mockResolvedValue({ prefs: [], emailAvailable: false, pushAvailable: false, vapidPublicKey: null, pushSubscriptions: 0 });
    const setPolicy = vi.spyOn(api.devices, "setPolicy").mockImplementation(async (p) => p);
    renderWith(<DevicesPage />, "owner");
    const up = await screen.findByLabelText("Upload speed per computer (kbit/s)");
    await userEvent.clear(up); await userEvent.type(up, "800");
    const day = screen.getByLabelText("Daily upload, whole organisation (MB)");
    await userEvent.clear(day); await userEvent.type(day, "500");
    await userEvent.click(screen.getByRole("button", { name: "Save policy" }));
    await waitFor(() => expect(setPolicy).toHaveBeenCalled());
    expect(setPolicy.mock.calls[0]![0]).toMatchObject({ deviceUploadKbps: 800, orgDailyUploadMb: 500, maxFileMb: 10 });
  });
});
