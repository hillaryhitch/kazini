import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LoginView } from "@/app/login/login-view";
import { renderWith } from "./utils";

const auth = vi.hoisted(() => ({
  providers: vi.fn(), discover: vi.fn(), login: vi.fn(), ldapLogin: vi.fn(), ssoStartUrl: vi.fn((id: string) => `/api/v1/auth/sso/${id}/start`),
}));
const params = vi.hoisted(() => ({ value: new URLSearchParams() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => "/login", useSearchParams: () => params.value }));
vi.mock("@/lib/api", async (orig) => {
  const real = await orig<typeof import("@/lib/api")>();
  return { ...real, MOCK: false, api: { ...real.api, auth: { ...real.api.auth, ...auth } } };
});

const PROVIDERS = {
  providers: [
    { id: "entra", type: "entra", label: "Microsoft Entra ID", kind: "redirect", startUrl: "/api/v1/auth/sso/entra/start" },
    { id: "adfs", type: "saml", label: "Corporate AD (ADFS)", kind: "redirect", startUrl: "/api/v1/auth/sso/adfs/start" },
    { id: "ad", type: "ldap", label: "Active Directory", kind: "password" },
  ],
  password: { enabled: true },
};

describe("enterprise sign-in page", () => {
  beforeEach(() => { params.value = new URLSearchParams(); Object.values(auth).forEach((f) => f.mockReset?.()); auth.providers.mockResolvedValue(PROVIDERS); auth.ssoStartUrl.mockImplementation((id: string) => `/api/v1/auth/sso/${id}/start`); });

  it("asks for the work email first and renders one button per configured provider", async () => {
    renderWith(<LoginView />);
    expect(screen.getByLabelText("Work email")).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    for (const label of ["Microsoft Entra ID", "Corporate AD (ADFS)", "Active Directory"]) expect(await screen.findByRole("button", { name: label })).toBeInTheDocument();
  });

  it("sends a mapped domain straight to its identity provider (home realm discovery)", async () => {
    const user = userEvent.setup();
    auth.discover.mockResolvedValue({ domain: "mtobank.co.ke", provider: PROVIDERS.providers[0], password: true, ssoOnly: false });
    renderWith(<LoginView />);
    await user.type(screen.getByLabelText("Work email"), "jane@mtobank.co.ke");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("Continuing to Microsoft Entra ID")).toBeInTheDocument();
    expect(auth.ssoStartUrl).toHaveBeenCalledWith("entra", "/", "jane@mtobank.co.ke");
  });

  it("shows the directory form for an LDAP domain and the password form for unknown domains", async () => {
    const user = userEvent.setup();
    auth.discover.mockResolvedValueOnce({ domain: "corp.example.com", provider: PROVIDERS.providers[2], password: true, ssoOnly: false });
    const { unmount } = renderWith(<LoginView />);
    await user.type(screen.getByLabelText("Work email"), "j@corp.example.com");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByLabelText("Directory password")).toBeInTheDocument();
    expect(screen.getByLabelText("Username")).toHaveValue("j@corp.example.com");
    unmount();
    auth.discover.mockResolvedValueOnce({ domain: "gmail.com", provider: null, password: true, ssoOnly: false });
    renderWith(<LoginView />);
    await user.type(screen.getByLabelText("Work email"), "someone@gmail.com");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByText("someone@gmail.com")).toBeInTheDocument();
  });

  it("explains SSO failures from the callback and validates the email", async () => {
    const user = userEvent.setup();
    params.value = new URLSearchParams("error=sso_failed&reason=not_invited");
    renderWith(<LoginView />);
    expect(screen.getByRole("alert")).toHaveTextContent("isn't set up for Kazini yet");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(screen.getByText("Enter your work email")).toBeInTheDocument());
    expect(auth.discover).not.toHaveBeenCalled();
  });

  it("offers a break-glass password form with ?local=1", async () => {
    params.value = new URLSearchParams("local=1");
    renderWith(<LoginView />);
    expect(screen.getByRole("heading", { name: "Administrator sign-in" })).toBeInTheDocument();
    expect(screen.getByLabelText("Work email")).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
  });
});
