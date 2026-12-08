"use client";
import { createContext, useContext, type ReactNode } from "react";
import { can as sharedCan, type Permission } from "@kazini/shared";
import type { Me } from "./types";

const MeContext = createContext<Me | null>(null);

export function MeProvider({ me, children }: { me: Me; children: ReactNode }) {
  return <MeContext.Provider value={me}>{children}</MeContext.Provider>;
}
export function useMe(): Me {
  const me = useContext(MeContext);
  if (!me) throw new Error("useMe must be used inside <MeProvider>");
  return me;
}
export function useMaybeMe(): Me | null { return useContext(MeContext); }

/** Permission check: trusts the server-sent permission list, falls back to the shared role map. */
export function checkPermission(me: Pick<Me, "role" | "permissions"> | null, p: Permission): boolean {
  if (!me) return false;
  if (Array.isArray(me.permissions) && me.permissions.length) return me.permissions.includes(p);
  return sharedCan(me.role, p);
}
export function useCan(p: Permission): boolean { return checkPermission(useMaybeMe(), p); }

/** Renders children only when allowed; otherwise `fallback` (default nothing). */
export function Can({ permission, children, fallback = null }: { permission: Permission; children: ReactNode; fallback?: ReactNode }) {
  return <>{useCan(permission) ? children : fallback}</>;
}

// ---------------------------------------------------------------- role hierarchy (owner > admin > manager > member > viewer)
import { ROLES, type Role } from "@kazini/shared";
export const roleRank = (r: Role) => ROLES.length - ROLES.indexOf(r);
/** Roles someone with `mine` may invite or grant: never above their own (api rule). */
export function assignableRoles(mine: Role): Role[] { return ROLES.filter((r) => roleRank(r) <= roleRank(mine)); }
/**
 * Whether `actor` may change or remove a member holding `target`. Needs members.manage and the
 * target can't outrank the actor. The api also refuses to remove or demote the last owner.
 */
export function canManageMember(actor: Pick<Me, "role" | "permissions">, target: Role, opts: { ownerCount?: number } = {}): boolean {
  if (!checkPermission(actor, "members.manage")) return false;
  if (roleRank(target) > roleRank(actor.role)) return false;
  if (target === "owner" && (opts.ownerCount ?? 2) <= 1) return false;
  return true;
}
