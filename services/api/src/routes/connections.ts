/**
 * Connections: the person-facing view of the credential vault.
 * - An admin can share a connection org-wide; anyone else connects their own, usable only by their own runs.
 * - Non-admins never see or remove another person's connection.
 * - Connect and disconnect are audited; every use is audited as credentials.decrypt and appears as tool.call in the trail.
 */
import type { FastifyInstance } from "fastify";
import { and, desc, eq, or } from "drizzle-orm";
import { z } from "zod";
import { Uuid } from "@kazini/shared";
import { agentTemplates, credentials, hires, users } from "../db/schema.js";
import { requireOrg } from "../lib/auth.js";
import { requirementStatus } from "../lib/connections.js";
import { badRequest, forbidden, notFound, parse } from "../lib/errors.js";
import { credentialOut } from "../lib/serialize.js";
import { credentialAad, maskSecret } from "../lib/vault.js";

const isAdmin = (role: string) => role === "owner" || role === "admin";

export async function connectionRoutes(app: FastifyInstance) {
  const { database, vault } = app.kz;

  app.get("/v1/connections", { config: { permission: "connections.own" } }, async (req) => {
    const a = requireOrg(req);
    const rows = await database.withOrg(a.orgId, (tx) => tx.select({ c: credentials, who: users.name }).from(credentials)
      .leftJoin(users, eq(users.id, credentials.createdBy))
      .where(and(eq(credentials.orgId, a.orgId), isAdmin(a.role) ? undefined : or(eq(credentials.scope, "org"), eq(credentials.createdBy, a.userId))))
      .orderBy(desc(credentials.createdAt)));
    return { items: rows.map((r) => ({ ...credentialOut(r.c), ownerName: r.who ?? null, mine: r.c.createdBy === a.userId, removable: isAdmin(a.role) || r.c.createdBy === a.userId })), nextCursor: null };
  });

  app.post("/v1/connections", { config: { permission: "connections.own", action: "connections.connect" } }, async (req, reply) => {
    const a = requireOrg(req);
    const body = parse(z.object({
      name: z.string().trim().min(1).max(120), connector: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{1,60}$/),
      type: z.enum(["api_key", "oauth2", "basic", "bearer", "custom"]),
      data: z.record(z.string(), z.string().max(16_000)).refine((d) => Object.keys(d).length > 0 && Object.keys(d).length <= 30, "data must have 1-30 fields"),
      shared: z.boolean().default(false),
    }).strict(), req.body);
    if (body.shared && !isAdmin(a.role)) throw forbidden("Only an admin can share a connection with the whole organisation");
    if (JSON.stringify(body.data).length > 64_000) throw badRequest("Connection data too large");
    const id = crypto.randomUUID();
    const sealed = await vault.encrypt(JSON.stringify(body.data), credentialAad(a.orgId, id), a.orgId);
    const row = await database.withOrg(a.orgId, async (tx) => {
      const [r] = await tx.insert(credentials).values({
        id, orgId: a.orgId, name: body.name, connector: body.connector, type: body.type, scope: body.shared ? "org" : "user",
        ciphertext: sealed.ciphertext, iv: sealed.iv, tag: sealed.tag, keyId: sealed.keyId, maskedHint: maskSecret(body.data), createdBy: a.userId,
      }).returning();
      return r!;
    });
    req.audit = { targetType: "connection", targetId: id, data: { connector: body.connector, scope: row.scope } };
    reply.status(201);
    return { connection: { ...credentialOut(row), ownerName: null, mine: true, removable: true } };
  });

  app.delete("/v1/connections/:id", { config: { permission: "connections.own", action: "connections.disconnect" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(z.object({ id: Uuid }), req.params, "params");
    const connector = await database.withOrg(a.orgId, async (tx) => {
      const [c] = await tx.select().from(credentials).where(and(eq(credentials.orgId, a.orgId), eq(credentials.id, id))).limit(1);
      // Someone else's private connection is indistinguishable from a missing one.
      if (!c || (!isAdmin(a.role) && c.createdBy !== a.userId && c.scope !== "org")) throw notFound("Connection");
      if (!isAdmin(a.role) && c.createdBy !== a.userId) throw forbidden("Only the person who connected this, or an admin, can disconnect it");
      await tx.delete(credentials).where(and(eq(credentials.orgId, a.orgId), eq(credentials.id, id)));
      return c.connector;
    });
    req.audit = { targetType: "connection", targetId: id, data: { connector } };
    return { ok: true };
  });

  /** The "Needs setup" checklist for one hire, from the point of view of the caller. */
  app.get("/v1/hires/:id/setup", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(z.object({ id: Uuid }), req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const [h] = await tx.select({ templateId: hires.templateId }).from(hires).where(and(eq(hires.orgId, a.orgId), eq(hires.id, id))).limit(1);
      if (!h) throw notFound("Hire");
      const [t] = await tx.select({ req: agentTemplates.requiredConnections }).from(agentTemplates).where(eq(agentTemplates.id, h.templateId)).limit(1);
      const items = await requirementStatus(tx, a.orgId, a.userId, t?.req ?? []);
      return { needsSetup: items.some((i) => !i.satisfied), items };
    });
  });
}
