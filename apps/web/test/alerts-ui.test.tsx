import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import { AlertPrefs } from "@/components/kz/alerts";
import { WaitingBanner } from "@/components/kz/waiting-banner";
import { disablePush, enablePush, urlBase64ToUint8Array } from "@/lib/push";
import type { AlertPrefsT } from "@/lib/types";
import { renderWith } from "./utils";

afterEach(() => { vi.restoreAllMocks(); });
const prefs = (o: Partial<AlertPrefsT> = {}): AlertPrefsT => ({
  prefs: [
    { event: "prompt", label: "The agent asks permission", inApp: true, email: true, push: false },
    { event: "run_finished", label: "A desktop task finishes", inApp: true, email: false, push: false },
  ],
  emailAvailable: true, pushAvailable: false, vapidPublicKey: null, pushSubscriptions: 0, ...o,
});

describe("alert preferences", () => {
  it("shows every event with a switch per channel and saves the whole list when one changes", async () => {
    vi.spyOn(api.notifications, "prefs").mockResolvedValue(prefs());
    const set = vi.spyOn(api.notifications, "setPrefs").mockResolvedValue();
    renderWith(<AlertPrefs />);
    const sw = await screen.findByRole("switch", { name: "E-mail: A desktop task finishes" });
    expect(sw).not.toBeChecked();
    await userEvent.click(sw);
    await waitFor(() => expect(set).toHaveBeenCalled());
    expect(set.mock.calls[0]![0]).toEqual([
      { event: "prompt", inApp: true, email: true, push: false },
      { event: "run_finished", inApp: true, email: true, push: false },
    ]);
  });
  it("disables a channel the server does not have, and says so", async () => {
    vi.spyOn(api.notifications, "prefs").mockResolvedValue(prefs({ emailAvailable: false, pushAvailable: false }));
    renderWith(<AlertPrefs />);
    expect(await screen.findByRole("switch", { name: "E-mail: A desktop task finishes" })).toBeDisabled();
    expect(screen.getByRole("switch", { name: "Browser push: A desktop task finishes" })).toBeDisabled();
    expect(screen.getByText(/E-mail is not set up on this server/)).toBeInTheDocument();
  });
  it("sends a test alert", async () => {
    vi.spyOn(api.notifications, "prefs").mockResolvedValue(prefs());
    const test = vi.spyOn(api.notifications, "test").mockResolvedValue();
    renderWith(<AlertPrefs />);
    await userEvent.click(await screen.findByRole("button", { name: /Send a test alert/ }));
    await waitFor(() => expect(test).toHaveBeenCalled());
  });
});

describe("browser push helper", () => {
  const fakeSw = (sub: { endpoint: string; keys: Record<string, string> }) => ({
    register: async () => ({ pushManager: {
      subscribe: async (o: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }) => { expect(o.userVisibleOnly).toBe(true); expect(o.applicationServerKey.length).toBe(65); return { endpoint: sub.endpoint, toJSON: () => sub, unsubscribe: async () => true }; },
      getSubscription: async () => ({ endpoint: sub.endpoint, unsubscribe: async () => true }),
    } }),
  });
  const vapid = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString("base64url");
  it("decodes a VAPID key", () => { expect(urlBase64ToUint8Array(vapid).length).toBe(65); });
  it("subscribes after permission is granted and sends the subscription to the server", async () => {
    const sent: unknown[] = [];
    const r = await enablePush(vapid, async (s) => { sent.push(s); }, { serviceWorker: fakeSw({ endpoint: "https://push.example/abc", keys: { p256dh: "p".repeat(30), auth: "a".repeat(12) } }), requestPermission: async () => "granted" });
    expect(r).toBe("enabled");
    expect(sent).toEqual([{ endpoint: "https://push.example/abc", keys: { p256dh: "p".repeat(30), auth: "a".repeat(12) } }]);
  });
  it("does nothing when the person blocks notifications", async () => {
    const sent: unknown[] = [];
    expect(await enablePush(vapid, async (s) => { sent.push(s); }, { serviceWorker: fakeSw({ endpoint: "x", keys: {} }), requestPermission: async () => "denied" })).toBe("denied");
    expect(sent).toEqual([]);
  });
  it("unsubscribes and tells the server which endpoint to forget", async () => {
    const gone: string[] = [];
    expect(await disablePush(async (e) => { gone.push(e); }, { serviceWorker: fakeSw({ endpoint: "https://push.example/abc", keys: {} }) })).toBe(true);
    expect(gone).toEqual(["https://push.example/abc"]);
  });
});

describe("waiting for approval banner", () => {
  it("says the run is waiting for your approval and not being billed, and links to the right place", () => {
    renderWith(<WaitingBanner approvals={[{ id: "a1", reason: "Open the Documents folder", desktop: true }]} />);
    expect(screen.getByText("Waiting for your approval")).toBeInTheDocument();
    expect(screen.getByText(/not being billed/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Devices" })).toHaveAttribute("href", "/devices");
  });
  it("links ordinary approvals to the approvals page", () => {
    renderWith(<WaitingBanner approvals={[{ id: "a1", reason: "Send the invoice" }]} />);
    expect(screen.getByRole("link", { name: "Open approvals" })).toHaveAttribute("href", "/approvals");
  });
});
