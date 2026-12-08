/** IdP group / claim -> Kazini role mapping (ARCHITECTURE §16.4). Pure functions, unit-tested. */
import { ROLES, type Role } from "@kazini/shared";

const rank = (r: Role) => ROLES.length - ROLES.indexOf(r); // owner highest

/** The CN of an LDAP DN ("CN=Kazini Admins,OU=Groups,DC=corp" -> "Kazini Admins"), else null. */
export function cnOf(dn: string): string | null {
  const m = /^\s*cn=((?:\\.|[^,])+)/i.exec(dn);
  return m ? m[1]!.replace(/\\(.)/g, "$1").trim() : null;
}

/** Normalise claim values (string, string[], comma lists are NOT split: group names may contain commas). */
export function groupsFrom(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  const arr = Array.isArray(value) ? value : [value];
  return arr.filter((v): v is string | number => typeof v === "string" || typeof v === "number").map(String).filter(Boolean).slice(0, 500);
}

/**
 * The highest role any of `groups` maps to, or null when none match. A group matches a mapping key
 * by exact value or (for LDAP DNs) by its CN, case-insensitively.
 */
export function mapGroupsToRole(groups: string[], mapping: Record<string, Role>): Role | null {
  const keys = new Map(Object.entries(mapping).map(([k, v]) => [k.trim().toLowerCase(), v]));
  if (keys.size === 0) return null;
  let best: Role | null = null;
  for (const g of groups) {
    const candidates = [g.trim().toLowerCase()];
    const cn = cnOf(g);
    if (cn) candidates.push(cn.toLowerCase());
    for (const c of candidates) {
      const r = keys.get(c);
      if (r && (!best || rank(r) > rank(best))) best = r;
    }
  }
  return best;
}

/**
 * Role to give a user at sign-in.
 *  - mapping enabled (non-empty roleMapping): mapped role, else the provider's defaultRole.
 *  - mapping disabled: existing role (unchanged) or defaultRole for a new membership.
 */
export function resolveRole(p: { roleMapping: Record<string, Role>; defaultRole: Role; syncRoles: boolean }, groups: string[], existing: Role | null): { role: Role; source: "mapping" | "default" | "existing" } {
  const mappingOn = Object.keys(p.roleMapping).length > 0;
  if (mappingOn && (existing === null || p.syncRoles)) {
    const mapped = mapGroupsToRole(groups, p.roleMapping);
    return mapped ? { role: mapped, source: "mapping" } : { role: p.defaultRole, source: "default" };
  }
  if (existing) return { role: existing, source: "existing" };
  return { role: p.defaultRole, source: "default" };
}
