import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, or } from "drizzle-orm";
import { z } from "zod";
import { Uuid } from "@kazini/shared";
import { credentials, customConnectors } from "../db/schema.js";
import { requireOrg } from "../lib/auth.js";
import { badRequest, notFound, parse } from "../lib/errors.js";
import { credentialOut } from "../lib/serialize.js";
import { credentialAad, maskSecret } from "../lib/vault.js";

const KeyParam = z.object({ key: z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}$/) });

export async function connectorAndCredentialRoutes(app: FastifyInstance) {
  const { database, connectors, vault } = app.kz;

  const customFor = (orgId: string) => database.withOrg(orgId, (tx) =>
    tx.select().from(customConnectors).where(eq(customConnectors.orgId, orgId)).orderBy(asc(customConnectors.key)));

  app.get("/v1/connectors", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const [builtin, custom] = await Promise.all([connectors.list(), customFor(a.orgId)]);
    const customItems = custom.map((c) => ({ ...c.manifest, key: c.key, custom: true, customId: c.id }));
    const customKeys = new Set(customItems.map((c) => c.key));
    return {
      items: [...(builtin as Array<{ key?: string }>).filter((b) => !customKeys.has(String(b.key))).map((b) => ({ ...b, custom: false })), ...customItems],
      nextCursor: null,
    };
  });

  app.get("/v1/connectors/:key", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const { key } = parse(KeyParam, req.params, "params");
    const [custom] = await database.withOrg(a.orgId, (tx) =>
      tx.select().from(customConnectors).where(and(eq(customConnectors.orgId, a.orgId), eq(customConnectors.key, key))).limit(1));
    if (custom) return { connector: { ...custom.manifest, key: custom.key, custom: true, customId: custom.id } };
    const c = await connectors.get(key);
    if (!c) throw notFound("Connector");
    return { connector: { ...(c as object), custom: false } };
  });

  app.post("/v1/connectors/generate", {
    config: { permission: "connectors.generate", action: "connectors.generate", rateLimit: { max: 10, timeWindow: "1 minute" } },
    bodyLimit: 5 * 1024 * 1024,
  }, async (req, reply) => {
    const a = requireOrg(req);
    const body = parse(z.object({
      name: z.string().trim().min(2).max(80),
      openapiUrl: z.string().url().max(2000).refine((u) => /^https?:\/\//i.test(u), "openapiUrl must be http(s)").optional(),
      openapiSpec: z.union([z.string().max(5_000_000), z.record(z.string(), z.unknown())]).optional(),
    }).refine((b) => Boolean(b.openapiUrl) !== Boolean(b.openapiSpec), { message: "Provide exactly one of openapiUrl or openapiSpec" }), req.body);
    const manifest = await connectors.generate(body);
    const saved = await database.withOrg(a.orgId, async (tx) => {
      const [row] = await tx.insert(customConnectors).values({ orgId: a.orgId, key: manifest.key, manifest: manifest as unknown as Record<string, unknown>, createdBy: a.userId })
        .onConflictDoUpdate({ target: [customConnectors.orgId, customConnectors.key], set: { manifest: manifest as unknown as Record<string, unknown> } })
        .returning();
      return row!;
    });
    req.audit = { targetType: "custom_connector", targetId: saved.id, data: { key: manifest.key, actions: manifest.actions.length } };
    reply.status(201);
    return { connector: { ...manifest, custom: true, customId: saved.id } };
  });

  // ---- Credentials vault ----
  app.get("/v1/credentials", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ connector: z.string().max(80).optional() }), req.query, "query");
    const rows = await database.withOrg(a.orgId, (tx) => tx.select().from(credentials)
      .where(and(eq(credentials.orgId, a.orgId), q.connector ? eq(credentials.connector, q.connector) : undefined,
        a.role === "owner" || a.role === "admin" ? undefined : or(eq(credentials.scope, "org"), eq(credentials.createdBy, a.userId)))).orderBy(desc(credentials.createdAt)));
    return { items: rows.map(credentialOut), nextCursor: null };
  });

  app.post("/v1/credentials", { config: { permission: "credentials.manage", action: "credentials.create" } }, async (req, reply) => {
    const a = requireOrg(req);
    const body = parse(z.object({
      name: z.string().trim().min(1).max(120), connector: z.string().trim().min(1).max(80),
      type: z.enum(["api_key", "oauth2", "basic", "bearer", "custom"]),
      data: z.record(z.string(), z.string().max(16_000)).refine((d) => Object.keys(d).length > 0 && Object.keys(d).length <= 30, "data must have 1-30 fields"),
    }), req.body);
    if (JSON.stringify(body.data).length > 64_000) throw badRequest("Credential data too large");
    const id = crypto.randomUUID();
    const sealed = await vault.encrypt(JSON.stringify(body.data), credentialAad(a.orgId, id), a.orgId);
    const row = await database.withOrg(a.orgId, async (tx) => {
      const [r] = await tx.insert(credentials).values({
        id, orgId: a.orgId, name: body.name, connector: body.connector, type: body.type,
        ciphertext: sealed.ciphertext, iv: sealed.iv, tag: sealed.tag, keyId: sealed.keyId, maskedHint: maskSecret(body.data), createdBy: a.userId,
      }).returning();
      return r!;
    });
    req.audit = { targetType: "credential", targetId: id, data: { connector: body.connector, type: body.type } };
    reply.status(201);
    return { credential: credentialOut(row) };
  });

  app.delete("/v1/credentials/:id", { config: { permission: "credentials.manage", action: "credentials.delete" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(z.object({ id: Uuid }), req.params, "params");
    await database.withOrg(a.orgId, async (tx) => {
      const [r] = await tx.delete(credentials).where(and(eq(credentials.orgId, a.orgId), eq(credentials.id, id))).returning({ id: credentials.id });
      if (!r) throw notFound("Credential");
    });
    req.audit = { targetType: "credential", targetId: id };
    return { ok: true };
  });
}

