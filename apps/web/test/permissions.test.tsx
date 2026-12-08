import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { can, ROLES } from "@kazini/shared";
import { assignableRoles, Can, canManageMember, checkPermission } from "@/lib/permissions";
import { MemoryCard } from "@/components/kz/memory";
import type { MemoryRecord } from "@/lib/types";
import { makeMe, renderWith } from "./utils";

const memory = (over: Partial<MemoryRecord> = {}): MemoryRecord => ({
  id: "m1", namespace: "org/o1", scope: "org", scopeId: "o1", scopeName: "Demo", strategy: "semantic", content: "Fiscal year ends 30 June",
  importance: 0.6, confidence: 0.8, trust: "verified", source: { kind: "human" }, status: "active", supersededBy: null, expiresAt: null,
  lastAccessedAt: null, accessCount: 2, redactions: null, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", ...over,
});

describe("permission gating", () => {
  it("trusts the server permission list and falls back to the shared role map", () => {
    expect(checkPermission(makeMe("viewer"), "hires.create")).toBe(false);
    expect(checkPermission({ role: "viewer", permissions: ["hires.create"] }, "hires.create")).toBe(true);
    expect(checkPermission({ role: "manager", permissions: [] }, "billing.view")).toBe(can("manager", "billing.view"));
    expect(checkPermission(null, "read")).toBe(false);
  });

  it("renders <Can> children only for allowed roles", () => {
    renderWith(<Can permission="hires.create" fallback={<span>no</span>}><button>Hire an agent</button></Can>, "member");
    expect(screen.queryByRole("button", { name: "Hire an agent" })).not.toBeInTheDocument();
    expect(screen.getByText("no")).toBeInTheDocument();
  });

  it("never lets anyone grant or manage above their own role", () => {
    expect(assignableRoles("admin")).toEqual(["admin", "manager", "member", "viewer"]);
    expect(assignableRoles("viewer")).toEqual(["viewer"]);
    expect(assignableRoles("owner")).toEqual([...ROLES]);
    expect(canManageMember(makeMe("admin"), "owner")).toBe(false);
    expect(canManageMember(makeMe("admin"), "manager")).toBe(true);
    expect(canManageMember(makeMe("manager"), "member")).toBe(false); // no members.manage
    expect(canManageMember(makeMe("owner"), "owner", { ownerCount: 1 })).toBe(false); // last owner
    expect(canManageMember(makeMe("owner"), "owner", { ownerCount: 2 })).toBe(true);
  });

  it("hides memory edit and forget from viewers but lets them forget their own preferences", async () => {
    const user = userEvent.setup();
    const { unmount } = renderWith(<MemoryCard m={memory()} />, "viewer");
    expect(screen.queryByRole("button", { name: "Memory actions" })).not.toBeInTheDocument();
    unmount();
    renderWith(<MemoryCard m={memory({ scope: "user", scopeId: "11111111-1111-4111-8111-111111111111", namespace: "user/11111111-1111-4111-8111-111111111111" })} />, "viewer");
    await user.click(screen.getByRole("button", { name: "Memory actions" }));
    expect(await screen.findByRole("menuitem", { name: "Forget" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Edit" })).not.toBeInTheDocument();
  });

  it("gives managers both edit and forget", async () => {
    const user = userEvent.setup();
    renderWith(<MemoryCard m={memory()} />, "manager");
    await user.click(screen.getByRole("button", { name: "Memory actions" }));
    expect(await screen.findByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Forget" })).toBeInTheDocument();
  });
});
