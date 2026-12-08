/** Connection requirements: which connectors an agent template needs, and whether a given user satisfies them. */
import { and, eq, or } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { credentials } from "../db/schema.js";

export interface RequirementStatus { requirement: string; alternatives: string[]; satisfied: boolean; via: "org" | "own" | null; connector: string | null }

/** `a|b` means any one connector satisfies the requirement. */
export const alternativesOf = (req: string) => req.split("|").map((x) => x.trim()).filter(Boolean);

/** A credential counts for a user when it is shared org-wide or the user connected it themselves. */
export async function requirementStatus(tx: Tx, orgId: string, userId: string | null, required: string[]): Promise<RequirementStatus[]> {
  if (!required.length) return [];
  const rows = await tx.select({ connector: credentials.connector, scope: credentials.scope, createdBy: credentials.createdBy }).from(credentials)
    .where(and(eq(credentials.orgId, orgId), userId ? or(eq(credentials.scope, "org"), eq(credentials.createdBy, userId)) : eq(credentials.scope, "org")));
  return required.map((requirement) => {
    const alternatives = alternativesOf(requirement);
    const mine = rows.find((r) => alternatives.includes(r.connector) && r.scope === "user");
    const shared = rows.find((r) => alternatives.includes(r.connector) && r.scope === "org");
    const hit = mine ?? shared;
    return { requirement, alternatives, satisfied: !!hit, via: mine ? "own" : shared ? "org" : null, connector: hit?.connector ?? null };
  });
}
