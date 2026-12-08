/**
 * Hire requests (ARCHITECTURE §17): hiring is admin-only (hires.create / divisions.create), so
 * everyone else asks. Requesters see their own requests; admins see all and approve (which creates
 * the hire or division with the requested monthly hours as its budget) or decline with a note.
 * Every action is audited; creates and approvals accept x-kz-idempotency-key.
 */
import type { FastifyInstance } from "fastify";
import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { can, CreateHireRequestInput, DeclineHireRequestInput, DecideHireRequestInput, HireRequestStatus, round2, Uuid } from "@kazini/shared";
import type { Tx } from "../db/client.js";
import { agentTemplates, divisionTemplates, hireRequests, hires, orgs, users } from "../db/schema.js";
import { requireOrg } from "../lib/auth.js";
import { AppError, badRequest, conflict, forbidden, notFound, parse } from "../lib/errors.js";
import { createStaffedDivision } from "../lib/divisions.js";
import { withIdempotency } from "../lib/idempotency.js";
import { divisionOut, hireOut } from "../lib/serialize.js";

const IdParam = z.object({ id: Uuid });
type ReqRow = typeof hireRequests.$inferSelect;

async function describe(tx: Tx, orgId: string, rows: ReqRow[]) {
  const tplIds = [...new Set(rows.map((r) => r.templateId).filter((x): x is string => Boolean(x)))];
  const dtplIds = [...new Set(rows.map((r) => r.divisionTemplateId).filter((x): x is string => Boolean(x)))];
  const userIds = [...new Set(rows.flatMap((r) => [r.requestedBy, r.decidedBy]).filter((x): x is string => Boolean(x)))];
  const [tpls, dtpls, people] = await Promise.all([
    tplIds.length ? tx.select().from(agentTemplates).where(and(inArray(agentTemplates.id, tplIds), or(isNull(agentTemplates.orgId), eq(agentTemplates.orgId, orgId)))) : [],
    dtplIds.length ? tx.select().from(divisionTemplates).where(and(inArray(divisionTemplates.id, dtplIds), or(isNull(divisionTemplates.orgId), eq(divisionTemplates.orgId, orgId)))) : [],
    userIds.length ? tx.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, userIds)) : [],
  ]);
  const t = new Map(tpls.map((x) => [x.id, x]));
  const d = new Map(dtpls.map((x) => [x.id, x]));
  const p = new Map(people.map((x) => [x.id, x]));
  const person = (id: string | null) => (id && p.get(id) ? { id, name: p.get(id)!.name || p.get(id)!.email, email: p.get(id)!.email } : null);
  return rows.map((r) => {
    const tpl = r.templateId ? t.get(r.templateId) : undefined;
    const dtpl = r.divisionTemplateId ? d.get(r.divisionTemplateId) : undefined;
    return {
      id: r.id, kind: r.templateId ? "agent" as const : "division" as const,
      templateId: r.templateId, divisionTemplateId: r.divisionTemplateId,
      template: tpl ? { id: tpl.id, name: tpl.name, title: tpl.title, category: tpl.category } : null,
      divisionTemplate: dtpl ? { id: dtpl.id, name: dtpl.name, roles: dtpl.structure.roles.length } : null,
      reason: r.reason, hoursPerMonth: r.hoursPerMonth, neededBy: r.neededBy, status: r.status,
      requestedBy: person(r.requestedBy), decidedBy: person(r.decidedBy), decidedAt: r.decidedAt?.toISOString() ?? null,
      decisionNote: r.decisionNote, hireId: r.hireId, divisionId: r.divisionId,
      createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
    };
  });
}

export async function hireRequestRoutes(app: FastifyInstance) {
  const { database } = app.kz;

  app.post("/v1/hire-requests", { config: { permission: "hires.request", action: "hire_requests.create" } }, async (req, reply) => {
    const a = requireOrg(req);
    const body = parse(CreateHireRequestInput, req.body);
    return withIdempotency(database, req, reply, `${a.orgId}:${a.userId}`, async () => {
      const out = await database.withOrg(a.orgId, async (tx) => {
        if (body.templateId) {
          const [t] = await tx.select({ id: agentTemplates.id, published: agentTemplates.published }).from(agentTemplates)
            .where(and(eq(agentTemplates.id, body.templateId), or(isNull(agentTemplates.orgId), eq(agentTemplates.orgId, a.orgId)))).limit(1);
          if (!t || !t.published) throw notFound("Agent template");
        } else {
          const [d] = await tx.select({ id: divisionTemplates.id }).from(divisionTemplates)
            .where(and(eq(divisionTemplates.id, body.divisionTemplateId!), or(isNull(divisionTemplates.orgId), eq(divisionTemplates.orgId, a.orgId)))).limit(1);
          if (!d) throw notFound("Division template");
        }
        if (body.neededBy && body.neededBy < new Date().toISOString().slice(0, 10)) throw badRequest("Needed-by date is in the past");
        const [row] = await tx.insert(hireRequests).values({
          orgId: a.orgId, requestedBy: a.userId, templateId: body.templateId ?? null, divisionTemplateId: body.divisionTemplateId ?? null,
          reason: body.reason, hoursPerMonth: body.hoursPerMonth, neededBy: body.neededBy ?? null,
        }).returning();
        return (await describe(tx, a.orgId, [row!]))[0]!;
      });
      req.audit = { targetType: "hire_request", targetId: out.id, data: { kind: out.kind, templateId: out.templateId, divisionTemplateId: out.divisionTemplateId, hoursPerMonth: out.hoursPerMonth } };
      reply.status(201);
      return { request: out };
    });
  });

  app.get("/v1/hire-requests", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ status: HireRequestStatus.optional(), mine: z.enum(["1", "true"]).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }), req.query, "query");
    const admin = can(a.role, "hires.create");
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select().from(hireRequests).where(and(
        eq(hireRequests.orgId, a.orgId),
        q.status ? eq(hireRequests.status, q.status) : undefined,
        !admin || q.mine ? eq(hireRequests.requestedBy, a.userId) : undefined,
      )).orderBy(desc(hireRequests.createdAt)).limit(q.limit);
      return { items: await describe(tx, a.orgId, rows), nextCursor: null, scope: admin && !q.mine ? "all" : "mine" };
    });
  });

  async function loadPending(tx: Tx, orgId: string, id: string) {
    const [r] = await tx.select().from(hireRequests).where(and(eq(hireRequests.orgId, orgId), eq(hireRequests.id, id))).for("update").limit(1);
    if (!r) throw notFound("Hire request");
    return r;
  }

  app.post("/v1/hire-requests/:id/approve", { config: { permission: "hires.create", action: "hire_requests.approve" } }, async (req, reply) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(DecideHireRequestInput, req.body ?? {});
    return withIdempotency(database, req, reply, `${a.orgId}:${a.userId}`, async () => {
      const result = await database.withOrg(a.orgId, async (tx) => {
        const r = await loadPending(tx, a.orgId, id);
        if (r.status === "approved") {
          // Approving twice is a no-op that returns what the first approval created.
          const [h] = r.hireId ? await tx.select().from(hires).where(and(eq(hires.orgId, a.orgId), eq(hires.id, r.hireId))).limit(1) : [];
          return { r, hire: h ?? null, division: null, replay: true };
        }
        if (r.status !== "pending") throw conflict(`Request is already ${r.status}`, "request_closed");
        const [org] = await tx.select({ markupPct: orgs.markupPct }).from(orgs).where(eq(orgs.id, a.orgId)).limit(1);
        const markup = 1 + Number(org?.markupPct ?? 0) / 100;
        let hire: typeof hires.$inferSelect | null = null;
        let division = null;
        if (r.templateId) {
          const [t] = await tx.select().from(agentTemplates)
            .where(and(eq(agentTemplates.id, r.templateId), or(isNull(agentTemplates.orgId), eq(agentTemplates.orgId, a.orgId)))).limit(1);
          if (!t || !t.published) throw new AppError(409, "template_unavailable", "That agent is no longer in the catalogue");
          const budget = Math.max(1, round2(r.hoursPerMonth * Number(t.hourlyRateKes) * markup));
          const [created] = await tx.insert(hires).values({
            // IDE and mailbox agents belong to the person who asked: their keys and mailbox are theirs.
            orgId: a.orgId, templateId: t.id, hiredBy: (t.features.includes("gateway") || t.features.includes("mailbox")) && r.requestedBy ? r.requestedBy : a.userId, displayName: t.name, hourlyRateKes: Number(t.hourlyRateKes),
            budgetCapKes: budget, toolGrants: t.defaultTools, notes: `Requested: ${r.reason}`.slice(0, 4000),
          }).returning();
          hire = created ?? null;
        } else if (r.divisionTemplateId) {
          const [dt] = await tx.select().from(divisionTemplates)
            .where(and(eq(divisionTemplates.id, r.divisionTemplateId), or(isNull(divisionTemplates.orgId), eq(divisionTemplates.orgId, a.orgId)))).limit(1);
          if (!dt) throw new AppError(409, "template_unavailable", "That division template is no longer available");
          const tplIds = dt.structure.roles.map((x) => x.templateId);
          const rates = await tx.select({ id: agentTemplates.id, rate: agentTemplates.hourlyRateKes }).from(agentTemplates).where(inArray(agentTemplates.id, tplIds));
          const avg = rates.length ? rates.reduce((s, x) => s + Number(x.rate), 0) / rates.length : 0;
          const budget = Math.max(1, round2(r.hoursPerMonth * avg * markup));
          division = await createStaffedDivision(tx, { orgId: a.orgId, userId: a.userId, templateId: dt.id, name: dt.name, goal: r.reason, budgetCapKes: budget });
        } else {
          throw new AppError(409, "template_unavailable", "The requested template was removed");
        }
        const [updated] = await tx.update(hireRequests).set({
          status: "approved", decidedBy: a.userId, decidedAt: new Date(), decisionNote: body.note ?? null,
          hireId: hire?.id ?? null, divisionId: division?.id ?? null,
        }).where(and(eq(hireRequests.orgId, a.orgId), eq(hireRequests.id, id), eq(hireRequests.status, "pending"))).returning();
        return { r: updated!, hire, division, replay: false };
      });
      const [described] = await database.withOrg(a.orgId, (tx) => describe(tx, a.orgId, [result.r]));
      req.audit = result.replay ? { skip: true } : {
        targetType: "hire_request", targetId: id,
        data: { hireId: result.hire?.id ?? null, divisionId: result.division?.id ?? null, hoursPerMonth: result.r.hoursPerMonth },
      };
      return {
        request: described,
        hire: result.hire ? hireOut(result.hire) : null,
        division: result.division ? divisionOut(result.division) : null,
      };
    });
  });

  app.post("/v1/hire-requests/:id/decline", { config: { permission: "hires.create", action: "hire_requests.decline" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(DeclineHireRequestInput, req.body);
    const out = await database.withOrg(a.orgId, async (tx) => {
      const r = await loadPending(tx, a.orgId, id);
      if (r.status !== "pending") throw conflict(`Request is already ${r.status}`, "request_closed");
      const [u] = await tx.update(hireRequests).set({ status: "declined", decidedBy: a.userId, decidedAt: new Date(), decisionNote: body.note })
        .where(and(eq(hireRequests.orgId, a.orgId), eq(hireRequests.id, id))).returning();
      return (await describe(tx, a.orgId, [u!]))[0]!;
    });
    req.audit = { targetType: "hire_request", targetId: id, data: { requestedBy: out.requestedBy?.id ?? null } };
    return { request: out };
  });

  app.post("/v1/hire-requests/:id/cancel", { config: { permission: "hires.request", action: "hire_requests.cancel" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const out = await database.withOrg(a.orgId, async (tx) => {
      const r = await loadPending(tx, a.orgId, id);
      if (r.requestedBy !== a.userId) throw forbidden("Only the person who asked can cancel a request");
      if (r.status !== "pending") throw conflict(`Request is already ${r.status}`, "request_closed");
      const [u] = await tx.update(hireRequests).set({ status: "cancelled", decidedAt: new Date() })
        .where(and(eq(hireRequests.orgId, a.orgId), eq(hireRequests.id, id))).returning();
      return (await describe(tx, a.orgId, [u!]))[0]!;
    });
    req.audit = { targetType: "hire_request", targetId: id };
    return { request: out };
  });
}
