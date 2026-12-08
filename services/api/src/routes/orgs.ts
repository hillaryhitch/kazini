import type { FastifyInstance } from "fastify";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { GatewayPolicy, Role, ROLES } from "@kazini/shared";
import { invitations, memberships, orgs, users } from "../db/schema.js";
import { requireOrg, userOrgs } from "../lib/auth.js";
import { randomToken, sha256 } from "../lib/crypto.js";
import { AppError, badRequest, conflict, forbidden, notFound, parse } from "../lib/errors.js";
import { validIpEntry } from "../lib/gateway.js";
import { orgOut } from "../lib/serialize.js";
import { orgDomains } from "./sso.js";

const Slug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/);
const rank = (r: Role) => ROLES.length - ROLES.indexOf(r); // owner highest

export async function orgRoutes(app: FastifyInstance) {
  const { database } = app.kz;

  app.get("/v1/orgs", { config: { permission: "authenticated" } }, async (req) => {
    const list = await userOrgs(database, req.auth!.userId);
    return { items: list.map((o) => ({ id: o.orgId, name: o.name, slug: o.slug, kind: o.kind, role: o.role })), nextCursor: null };
  });

  // Platform admins create tenants. They are NOT given access to the tenant: the named owner is
  // added (or invited) instead.
  app.post("/v1/orgs", { config: { permission: "authenticated", platformAdmin: true, action: "orgs.create" } }, async (req, reply) => {
    const body = parse(z.object({
      name: z.string().trim().min(2).max(120), slug: Slug, kind: z.enum(["internal", "external"]).default("external"),
      markupPct: z.number().min(0).max(500).default(0), ownerEmail: z.string().trim().toLowerCase().email(),
    }), req.body);
    const id = crypto.randomUUID();
    const [owner] = await database.db.select().from(users).where(sql`lower(${users.email}) = ${body.ownerEmail}`).limit(1);
    const inviteToken = owner ? null : randomToken(32);
    const org = await database.withOrg(id, async (tx) => {
      try {
        const [o] = await tx.insert(orgs).values({ id, name: body.name, slug: body.slug, kind: body.kind, markupPct: body.markupPct }).returning();
        if (owner) await tx.insert(memberships).values({ orgId: id, userId: owner.id, role: "owner" });
        else await tx.insert(invitations).values({ orgId: id, email: body.ownerEmail, role: "owner", tokenHash: sha256(inviteToken!), invitedBy: req.auth!.userId, expiresAt: new Date(Date.now() + 7 * 86400_000) });
        return o!;
      } catch (err) {
        if ((err as { code?: string }).code === "23505") throw conflict("Slug already in use", "slug_taken");
        throw err;
      }
    });
    req.audit = { orgId: id, targetType: "org", targetId: id };
    reply.status(201);
    return { org: orgOut(org), ownerInvitationToken: inviteToken };
  });

  app.get("/v1/orgs/current", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => {
      const [o] = await tx.select().from(orgs).where(eq(orgs.id, a.orgId)).limit(1);
      if (!o) throw notFound("Organisation");
      return { org: orgOut(o), role: a.role };
    });
  });

  app.patch("/v1/orgs/current", { config: { permission: "org.manage", action: "orgs.update" } }, async (req) => {
    const a = requireOrg(req);
    const body = parse(z.object({
      name: z.string().trim().min(2).max(120).optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
      markupPct: z.number().min(0).max(500).optional(),
    }).strict(), req.body);
    if (body.name === undefined && body.settings === undefined && body.markupPct === undefined) throw new AppError(400, "validation_error", "Nothing to update");
    if (body.markupPct !== undefined && !a.platformAdmin) throw forbidden("Only platform administrators can change the markup");
    if (body.settings && JSON.stringify(body.settings).length > 32_000) throw new AppError(400, "bad_request", "settings too large");
    if (body.settings?.trail !== undefined) {
      // Agent trail retention (§15.2): days, 1..3650.
      body.settings.trail = parse(z.object({ retentionDays: z.number().int().min(1).max(3650) }).strict(), body.settings.trail, "settings.trail");
    }
    if (body.settings?.harness !== undefined) {
      // Models an admin calls "strong": the hire flow recommends Handsfree for them. A recommendation only, never an automatic switch.
      body.settings.harness = parse(z.object({ strongModels: z.array(z.string().trim().min(1).max(120)).max(50) }).strict(), body.settings.harness, "settings.harness");
    }
    return database.withOrg(a.orgId, async (tx) => {
      const [cur] = await tx.select().from(orgs).where(eq(orgs.id, a.orgId)).limit(1);
      if (!cur) throw notFound("Organisation");
      if (body.settings?.gateway !== undefined) {
        const gp = parse(GatewayPolicy, body.settings.gateway, "settings.gateway");
        for (const e of gp.defaultIpAllowlist) if (!validIpEntry(e)) throw badRequest(`Invalid IP or CIDR: ${e}`);
        body.settings.gateway = gp;
      }
      if (body.settings?.auth !== undefined) {
        // SSO-only (§16.5): the domains covered are those of the SSO providers bound to this org in
        // env, never free text, so an org cannot switch off passwords for someone else's domain.
        const authSettings = parse(z.object({ ssoOnly: z.boolean() }).strict(), body.settings.auth, "settings.auth");
        const domains = orgDomains(app.kz.config.ssoProviders, cur.slug);
        if (authSettings.ssoOnly && domains.length === 0) throw new AppError(400, "no_sso_provider", "Configure an SSO provider with domains for this organisation before turning off passwords");
        body.settings.auth = { ssoOnly: authSettings.ssoOnly, domains };
      }
      // Memory policy is managed through /v1/memory/policy only.
      let settings: Record<string, unknown> | undefined;
      if (body.settings) {
        settings = { ...cur.settings, ...body.settings };
        if (cur.settings.memory !== undefined) settings.memory = cur.settings.memory; else delete settings.memory;
      }
      const [o] = await tx.update(orgs).set({
        ...(body.name ? { name: body.name } : {}), ...(settings ? { settings } : {}),
        ...(body.markupPct !== undefined ? { markupPct: body.markupPct } : {}),
      }).where(eq(orgs.id, a.orgId)).returning();
      const ssoAuth = body.settings?.auth as { ssoOnly: boolean; domains: string[] } | undefined;
      req.audit = { targetType: "org", targetId: a.orgId, data: { fields: Object.keys(body), ...(ssoAuth ? { ssoOnly: ssoAuth.ssoOnly, domains: ssoAuth.domains } : {}) } };
      return { org: orgOut(o!) };
    });
  });

  // ---- Members ----
  app.get("/v1/members", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select({ userId: memberships.userId, role: memberships.role, joinedAt: memberships.createdAt, email: users.email, name: users.name, disabled: users.disabled })
        .from(memberships).innerJoin(users, eq(users.id, memberships.userId))
        .where(eq(memberships.orgId, a.orgId)).orderBy(asc(memberships.createdAt));
      const pending = await tx.select().from(invitations)
        .where(and(eq(invitations.orgId, a.orgId), sql`${invitations.acceptedAt} is null and ${invitations.expiresAt} > now()`));
      return {
        items: rows.map((r) => ({ ...r, joinedAt: r.joinedAt.toISOString() })),
        invitations: pending.map((i) => ({ id: i.id, email: i.email, role: i.role, expiresAt: i.expiresAt.toISOString() })),
        nextCursor: null,
      };
    });
  });

  app.post("/v1/invitations", { config: { permission: "members.manage", action: "invitations.create" } }, async (req, reply) => {
    const a = requireOrg(req);
    const body = parse(z.object({ email: z.string().trim().toLowerCase().email().max(254), role: Role }), req.body);
    if (rank(body.role) > rank(a.role)) throw forbidden("You cannot invite someone with a higher role than yours");
    const token = randomToken(32);
    const inv = await database.withOrg(a.orgId, async (tx) => {
      const existing = await tx.select({ id: memberships.id }).from(memberships).innerJoin(users, eq(users.id, memberships.userId))
        .where(and(eq(memberships.orgId, a.orgId), sql`lower(${users.email}) = ${body.email}`)).limit(1);
      if (existing.length) throw conflict("That person is already a member", "already_member");
      const [i] = await tx.insert(invitations).values({
        orgId: a.orgId, email: body.email, role: body.role, tokenHash: sha256(token), invitedBy: a.userId,
        expiresAt: new Date(Date.now() + 7 * 86400_000),
      }).returning();
      return i!;
    });
    req.audit = { targetType: "invitation", targetId: inv.id, data: { role: body.role } };
    reply.status(201);
    // The token is returned once so the inviter can share the link (no email delivery in v1).
    return { invitation: { id: inv.id, email: inv.email, role: inv.role, expiresAt: inv.expiresAt.toISOString() }, token, acceptPath: `/accept-invitation?token=${token}` };
  });

  const guardMemberChange = async (tx: Parameters<Parameters<typeof database.withOrg>[1]>[0], orgId: string, actorRole: Role, targetUserId: string, newRole?: Role) => {
    const [m] = await tx.select().from(memberships).where(and(eq(memberships.orgId, orgId), eq(memberships.userId, targetUserId))).limit(1);
    if (!m) throw notFound("Member");
    if (rank(m.role as Role) > rank(actorRole)) throw forbidden("You cannot change a member with a higher role than yours");
    if (newRole && rank(newRole) > rank(actorRole)) throw forbidden("You cannot grant a role higher than yours");
    if (m.role === "owner" && newRole !== "owner") {
      const [row] = await tx.execute<{ n: number }>(sql`select count(*)::int n from memberships where org_id = ${orgId} and role = 'owner'`);
      if (Number(row?.n ?? 0) <= 1) throw conflict("An organisation must keep at least one owner", "last_owner");
    }
    return m;
  };

  app.patch("/v1/members/:userId", { config: { permission: "members.manage", action: "members.update" } }, async (req) => {
    const a = requireOrg(req);
    const { userId } = parse(z.object({ userId: z.string().uuid() }), req.params, "params");
    const { role } = parse(z.object({ role: Role }), req.body);
    return database.withOrg(a.orgId, async (tx) => {
      await guardMemberChange(tx, a.orgId, a.role, userId, role);
      const [m] = await tx.update(memberships).set({ role }).where(and(eq(memberships.orgId, a.orgId), eq(memberships.userId, userId))).returning();
      req.audit = { targetType: "member", targetId: userId, data: { role } };
      return { member: { userId: m!.userId, role: m!.role } };
    });
  });

  app.delete("/v1/members/:userId", { config: { permission: "members.manage", action: "members.remove" } }, async (req) => {
    const a = requireOrg(req);
    const { userId } = parse(z.object({ userId: z.string().uuid() }), req.params, "params");
    await database.withOrg(a.orgId, async (tx) => {
      await guardMemberChange(tx, a.orgId, a.role, userId);
      await tx.delete(memberships).where(and(eq(memberships.orgId, a.orgId), eq(memberships.userId, userId)));
    });
    req.audit = { targetType: "member", targetId: userId };
    return { ok: true };
  });
}
