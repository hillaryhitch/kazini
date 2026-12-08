import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { permissionsFor, type Role } from "@kazini/shared";
import { render } from "@testing-library/react";
import { MeProvider } from "@/lib/permissions";
import { TooltipProvider } from "@/components/ui/misc";
import type { Me } from "@/lib/types";

export function makeMe(role: Role, over: Partial<Me> = {}): Me {
  return {
    user: { id: "11111111-1111-4111-8111-111111111111", email: "grace@example.co.ke", name: "Grace Mwende", platformAdmin: false },
    memberships: [{ orgId: "o1", orgName: "Demo", orgSlug: "demo", orgKind: "internal", role }],
    org: { id: "o1", name: "Demo", slug: "demo", kind: "internal", markupPct: 0, currency: "KES", settings: {}, createdAt: "2026-11-01T00:00:00Z" },
    role, permissions: permissionsFor(role), csrfToken: "t", ...over,
  };
}
export function renderWith(ui: ReactNode, role: Role = "owner") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}><TooltipProvider><MeProvider me={makeMe(role)}>{ui}</MeProvider></TooltipProvider></QueryClientProvider>);
}
