import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { DivisionStructure, round2 } from "@kazini/shared";
import type { Tx } from "../db/client.js";
import { agentTemplates, divisions, divisionTemplates, hires, orgs, type Structure, type StructureRole } from "../db/schema.js";
import { badRequest, notFound, validationError } from "./errors.js";

/** Lead gets 30% of the budget; the remaining 70% is split evenly across the other members. */
export function splitBudget(total: number, memberCount: number): { lead: number; member: number } {
  if (memberCount <= 1) return { lead: round2(total), member: 0 };
  const lead = round2(total * 0.3);
  return { lead, member: round2((total - lead) / (memberCount - 1)) };
}

/** Create a division and staff every role with a new hire. */
export async function createStaffedDivision(tx: Tx, p: {
  orgId: string; userId: string | null; templateId?: string; structure?: Structure; name: string; goal: string; budgetCapKes: number;
}) {
  let structure: Structure;
  let templateId: string | null = null;
  if (p.templateId) {
    const [t] = await tx.select().from(divisionTemplates)
      .where(and(eq(divisionTemplates.id, p.templateId), or(isNull(divisionTemplates.orgId), eq(divisionTemplates.orgId, p.orgId)))).limit(1);
    if (!t) throw notFound("Division template");
    structure = t.structure;
    templateId = t.id;
  } else if (p.structure) {
    structure = p.structure;
  } else throw badRequest("templateId or structure required");
  const parsed = DivisionStructure.safeParse(structure);
  if (!parsed.success) throw validationError(parsed.error, "structure");
  const roles = parsed.data.roles.map((r) => ({ ...r }));
  const keys = new Set(roles.map((r) => r.key));
  if (keys.size !== roles.length) throw badRequest("Duplicate role keys in structure");
  for (const r of roles) if (r.reportsTo !== null && !keys.has(r.reportsTo)) throw badRequest(`Role ${r.key} reports to unknown role ${r.reportsTo}`);

  const tplIds = [...new Set(roles.map((r) => r.templateId))];
  const tpls = await tx.select().from(agentTemplates)
    .where(and(inArray(agentTemplates.id, tplIds), or(isNull(agentTemplates.orgId), eq(agentTemplates.orgId, p.orgId))));
  const byId = new Map(tpls.map((t) => [t.id, t]));
  for (const r of roles) if (!byId.get(r.templateId)?.published) throw badRequest(`Role ${r.key}: agent template not available`);

  const [div] = await tx.insert(divisions).values({
    orgId: p.orgId, templateId, name: p.name, goal: p.goal, budgetCapKes: p.budgetCapKes, structure: { roles }, createdBy: p.userId,
  }).returning();
  const split = splitBudget(p.budgetCapKes, roles.length);
  let leadHireId: string | null = null;
  for (const role of roles) {
    const t = byId.get(role.templateId)!;
    const isLead = role.reportsTo === null;
    const [h] = await tx.insert(hires).values({
      orgId: p.orgId, templateId: t.id, divisionId: div!.id, hiredBy: p.userId,
      displayName: `${role.title} · ${p.name}`.slice(0, 80), hourlyRateKes: Number(t.hourlyRateKes),
      budgetCapKes: isLead ? split.lead : split.member, toolGrants: t.defaultTools ?? [],
      notes: role.responsibilities || null,
    }).returning({ id: hires.id });
    role.hireId = h!.id;
    if (isLead) leadHireId = h!.id;
  }
  const [updated] = await tx.update(divisions).set({ structure: { roles }, leadHireId })
    .where(and(eq(divisions.orgId, p.orgId), eq(divisions.id, div!.id))).returning();
  return updated!;
}

export const DEFAULT_NEW_HIRE_HOURS = 20;

export type CustomMember = { hireId: string; responsibilities?: string } | { templateId: string; displayName?: string; hours?: number; responsibilities?: string };

/**
 * A division an admin builds by hand: a lead and specialists, each either an agent that is already
 * hired (and not in another division) or one hired now with a budget in hours (default 20). A new hire's
 * budget is hours x its own hourly rate plus the org markup, so every agent is paid for its own minutes
 * at its own rate; the division budget is the sum of its members' budgets.
 */
export async function createCustomDivision(tx: Tx, p: { orgId: string; userId: string | null; name: string; goal: string; lead: CustomMember; specialists: CustomMember[] }) {
  const members = [p.lead, ...p.specialists];
  const existingIds = members.filter((m): m is { hireId: string; responsibilities?: string } => "hireId" in m).map((m) => m.hireId);
  if (new Set(existingIds).size !== existingIds.length) throw badRequest("An agent can only appear once in a division");
  const existing = existingIds.length ? await tx.select().from(hires).where(and(eq(hires.orgId, p.orgId), inArray(hires.id, existingIds))) : [];
  const byHire = new Map(existing.map((h) => [h.id, h]));
  for (const id of existingIds) {
    const h = byHire.get(id);
    if (!h) throw notFound("Hire");
    if (h.status !== "active") throw badRequest(`${h.displayName} is ${h.status} and cannot join a division`);
    if (h.divisionId) throw badRequest(`${h.displayName} already belongs to a division`);
  }
  const newTplIds = [...new Set(members.filter((m): m is Extract<CustomMember, { templateId: string }> => "templateId" in m).map((m) => m.templateId))];
  const tpls = newTplIds.length ? await tx.select().from(agentTemplates).where(and(inArray(agentTemplates.id, newTplIds), or(isNull(agentTemplates.orgId), eq(agentTemplates.orgId, p.orgId)))) : [];
  const tplById = new Map(tpls.map((t) => [t.id, t]));
  for (const id of newTplIds) if (!tplById.get(id)?.published) throw badRequest("One of the agents to hire is not available in the catalogue");
  const [org] = await tx.select({ markupPct: orgs.markupPct }).from(orgs).where(eq(orgs.id, p.orgId)).limit(1);
  const markup = Number(org?.markupPct ?? 0);

  // Existing hires keep their own budget; new ones get hours x rate x (1 + markup).
  const plan = members.map((m, i) => {
    const key = i === 0 ? "lead" : `specialist-${i}`;
    if ("hireId" in m) {
      const h = byHire.get(m.hireId)!;
      return { key, m, hire: h, templateId: h.templateId, title: h.displayName, cap: Number(h.budgetCapKes), rate: Number(h.hourlyRateKes), hours: null as number | null };
    }
    const t = tplById.get(m.templateId)!;
    const hours = m.hours ?? DEFAULT_NEW_HIRE_HOURS;
    return { key, m, hire: null, templateId: t.id, title: m.displayName?.trim() || t.title, cap: round2(hours * Number(t.hourlyRateKes) * (1 + markup / 100)), rate: Number(t.hourlyRateKes), hours };
  });
  const roles = plan.map((r, i) => ({ key: r.key, title: r.title.slice(0, 100), templateId: r.templateId, reportsTo: i === 0 ? null : "lead", responsibilities: (r.m.responsibilities ?? "").slice(0, 2000) }));
  const parsed = DivisionStructure.safeParse({ roles });
  if (!parsed.success) throw validationError(parsed.error, "structure");
  const total = round2(plan.reduce((s, r) => s + r.cap, 0));
  if (!(total > 0)) throw badRequest("The division needs a budget above zero: give new agents some hours");

  const [div] = await tx.insert(divisions).values({ orgId: p.orgId, templateId: null, name: p.name, goal: p.goal, budgetCapKes: total, structure: { roles }, createdBy: p.userId }).returning();
  let leadHireId: string | null = null;
  const done: StructureRole[] = [];
  for (const r of plan) {
    let hireId: string;
    if (r.hire) {
      await tx.update(hires).set({ divisionId: div!.id }).where(and(eq(hires.orgId, p.orgId), eq(hires.id, r.hire.id)));
      hireId = r.hire.id;
    } else {
      const t = tplById.get(r.templateId)!;
      const m = r.m as Extract<CustomMember, { templateId: string }>;
      const [h] = await tx.insert(hires).values({
        orgId: p.orgId, templateId: t.id, divisionId: div!.id, hiredBy: p.userId, displayName: (m.displayName?.trim() || `${t.name} · ${p.name}`).slice(0, 80),
        hourlyRateKes: Number(t.hourlyRateKes), budgetCapKes: r.cap, toolGrants: t.defaultTools ?? [], notes: m.responsibilities || null,
      }).returning({ id: hires.id });
      hireId = h!.id;
    }
    if (r.key === "lead") leadHireId = hireId;
    const role = roles.find((x) => x.key === r.key)!;
    done.push({ ...role, hireId });
  }
  const [updated] = await tx.update(divisions).set({ structure: { roles: done }, leadHireId }).where(and(eq(divisions.orgId, p.orgId), eq(divisions.id, div!.id))).returning();
  return updated!;
}
