/** Gateway key management (ARCHITECTURE §18): create, rotate with grace, revoke, list with usage. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { CreateGatewayKeyInput, RotateGatewayKeyInput, UpdateGatewayKeyInput, Uuid } from "@kazini/shared";
import type { Tx } from "../db/client.js";
import { agentTemplates, gatewayKeys, hireRequests, hires, orgs, runs, users } from "../db/schema.js";
import { requireOrg } from "../lib/auth.js";
import type { OrgAuth } from "../lib/context.js";
import { badRequest, forbidden, notFound, parse } from "../lib/errors.js";
import { generateKey, policyOf, validIpEntry } from "../lib/gateway.js";
const iso = (d: Date) => d.toISOString();
import { writeAudit } from "../lib/audit.js";

const isAdmin = (role: string) => role === "owner" || role === "admin";
type Row = typeof gatewayKeys.$inferSelect;

export const keyOut = (k: Row, createdByName?: string | null) => ({
  id: k.id, hireId: k.hireId, label: k.label, prefix: k.prefix, status: k.status,
  active: k.status === "active" && (!k.expiresAt || k.expiresAt.getTime() > Date.now()),
  expiresAt: k.expiresAt ? iso(k.expiresAt) : null, ipAllowlist: k.ipAllowlist, rateLimitPerMin: k.rateLimitPerMin,
  lastUsedAt: k.lastUsedAt ? iso(k.lastUsedAt) : null, requestCount: Number(k.requestCount),
  inputTokens: Number(k.inputTokens), outputTokens: Number(k.outputTokens), createdAt: iso(k.createdAt),
  createdBy: k.createdBy, createdByName: createdByName ?? null, rotatedFrom: k.rotatedFrom,
});

/** Create a key (and the long-lived run its usage is metered against). Returns the plaintext once. */
export async function createGatewayKey(tx: Tx, p: { orgId: string; hireId: string; userId: string; label?: string; ipAllowlist?: string[]; rateLimitPerMin?: number; rotatedFrom?: string }) {
  const g = generateKey();
  let ips = p.ipAllowlist ?? [];
  if (!ips.length) {
    const [o] = await tx.select({ settings: orgs.settings }).from(orgs).where(eq(orgs.id, p.orgId)).limit(1);
    ips = policyOf(o?.settings).defaultIpAllowlist;
  }
  const [run] = await tx.insert(runs).values({
    orgId: p.orgId, kind: "agent", refId: p.hireId, status: "succeeded", input: { gateway: true, keyPrefix: g.prefix }, triggeredBy: p.userId,
    startedAt: new Date(), finishedAt: new Date(),
  }).returning({ id: runs.id });
  const [row] = await tx.insert(gatewayKeys).values({
    orgId: p.orgId, hireId: p.hireId, runId: run!.id, createdBy: p.userId, label: p.label ?? "", prefix: g.prefix, keyHash: g.hash,
    ipAllowlist: ips, rateLimitPerMin: p.rateLimitPerMin ?? 60, rotatedFrom: p.rotatedFrom ?? null,
  }).returning();
  return { row: row!, key: g.key };
}

/** Base URLs IDEs should use: GATEWAY_PUBLIC_URL when set, else the host the request came in on (behind the web proxy, x-forwarded-host). */
export function gatewayEndpoints(publicUrl: string | undefined, req: FastifyRequest) {
  const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0] ?? req.protocol;
  const host = (req.headers["x-forwarded-host"] as string | undefined) ?? req.headers.host ?? "localhost";
  const base = publicUrl?.replace(/\/+$/, "") ?? `${proto}://${host}`;
  return { anthropic: `${base}/gateway/anthropic`, openai: `${base}/gateway/openai/v1`, base };
}

export async function gatewayKeyRoutes(app: FastifyInstance) {
  const { database } = app.kz;
  const Params = z.object({ id: Uuid });
  const KeyParams = z.object({ id: Uuid, keyId: Uuid });

  const endpoints = (req: FastifyRequest) => gatewayEndpoints(app.kz.config.GATEWAY_PUBLIC_URL, req);

  /** The caller must be an admin, or the person who requested (and so uses) this hire. */
  async function access(tx: Tx, a: OrgAuth, hireId: string) {
    const [h] = await tx.select({ h: hires, features: agentTemplates.features }).from(hires)
      .innerJoin(agentTemplates, eq(agentTemplates.id, hires.templateId)).where(and(eq(hires.orgId, a.orgId), eq(hires.id, hireId))).limit(1);
    if (!h) throw notFound("Hire");
    if (!h.features.includes("gateway")) throw badRequest("This agent does not have an IDE gateway");
    if (!isAdmin(a.role)) {
      const [r] = await tx.select({ id: hireRequests.id }).from(hireRequests)
        .where(and(eq(hireRequests.orgId, a.orgId), eq(hireRequests.hireId, hireId), eq(hireRequests.requestedBy, a.userId))).limit(1);
      if (!r && h.h.hiredBy !== a.userId) throw forbidden("Only the person this agent was hired for, or an admin, can manage its keys");
    }
    return h.h;
  }
  const validate = (ips: string[] | undefined) => { for (const e of ips ?? []) if (!validIpEntry(e)) throw badRequest(`Invalid IP or CIDR: ${e}`); };

  app.get("/v1/hires/:id/gateway-keys", { config: { permission: "hires.request" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(Params, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      await access(tx, a, id);
      const rows = await tx.select({ k: gatewayKeys, who: users.name }).from(gatewayKeys).leftJoin(users, eq(users.id, gatewayKeys.createdBy))
        .where(and(eq(gatewayKeys.orgId, a.orgId), eq(gatewayKeys.hireId, id), isAdmin(a.role) ? undefined : eq(gatewayKeys.createdBy, a.userId)))
        .orderBy(desc(gatewayKeys.createdAt)).limit(100);
      const ids = rows.map((r) => r.k.id);
      const daily = ids.length ? await tx.execute<{ day: string; key_id: string; requests: string; input: string; output: string; errors: string }>(sql`
        select to_char(date_trunc('day', at), 'YYYY-MM-DD') as day, key_id, count(*) requests, sum(input_tokens) input, sum(output_tokens) output,
          count(*) filter (where status >= 400) errors
        from gateway_requests where org_id = ${a.orgId} and hire_id = ${id} and at > now() - interval '14 days'
        ${isAdmin(a.role) ? sql`` : sql`and key_id in (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)})`}
        group by 1, 2 order by 1`) : [];
      const byDay = new Map<string, { day: string; requests: number; inputTokens: number; outputTokens: number; errors: number }>();
      for (let i = 13; i >= 0; i--) { const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10); byDay.set(d, { day: d, requests: 0, inputTokens: 0, outputTokens: 0, errors: 0 }); }
      for (const r of daily) { const e = byDay.get(r.day); if (e) { e.requests += Number(r.requests); e.inputTokens += Number(r.input); e.outputTokens += Number(r.output); e.errors += Number(r.errors); } }
      return { keys: rows.map((r) => keyOut(r.k, r.who)), usage: [...byDay.values()], endpoints: endpoints(req) };
    });
  });

  app.post("/v1/hires/:id/gateway-keys", { config: { permission: "hires.request", action: "gateway.key.create" } }, async (req, reply) => {
    const a = requireOrg(req);
    const { id } = parse(Params, req.params, "params");
    const body = parse(CreateGatewayKeyInput, req.body ?? {});
    validate(body.ipAllowlist);
    const out = await database.withOrg(a.orgId, async (tx) => {
      const h = await access(tx, a, id);
      if (h.status !== "active") throw badRequest("The agent is not active");
      const [{ n } = { n: 0 }] = await tx.select({ n: sql<number>`count(*)::int` }).from(gatewayKeys)
        .where(and(eq(gatewayKeys.orgId, a.orgId), eq(gatewayKeys.hireId, id), eq(gatewayKeys.createdBy, a.userId), eq(gatewayKeys.status, "active")));
      if (n >= 10) throw badRequest("Too many active keys; revoke one first");
      const c = await createGatewayKey(tx, { orgId: a.orgId, hireId: id, userId: a.userId, ...body });
      await writeAudit(tx, { orgId: a.orgId, actorUserId: a.userId, action: "gateway.key.create", targetType: "gateway_key", targetId: c.row.id, ip: req.ip, data: { hireId: id, prefix: c.row.prefix } });
      return c;
    });
    req.audit = { skip: true };
    reply.status(201);
    return { key: out.key, shownOnce: true, gatewayKey: keyOut(out.row), endpoints: endpoints(req) };
  });

  app.patch("/v1/hires/:id/gateway-keys/:keyId", { config: { permission: "hires.request", action: "gateway.key.update" } }, async (req) => {
    const a = requireOrg(req);
    const { id, keyId } = parse(KeyParams, req.params, "params");
    const body = parse(UpdateGatewayKeyInput, req.body ?? {});
    validate(body.ipAllowlist);
    return database.withOrg(a.orgId, async (tx) => {
      await access(tx, a, id);
      const [k] = await tx.update(gatewayKeys).set(body).where(and(eq(gatewayKeys.orgId, a.orgId), eq(gatewayKeys.hireId, id), eq(gatewayKeys.id, keyId),
        isAdmin(a.role) ? undefined : eq(gatewayKeys.createdBy, a.userId))).returning();
      if (!k) throw notFound("Key");
      req.audit = { targetType: "gateway_key", targetId: keyId, data: { fields: Object.keys(body) } };
      return { gatewayKey: keyOut(k) };
    });
  });

  app.post("/v1/hires/:id/gateway-keys/:keyId/rotate", { config: { permission: "hires.request", action: "gateway.key.rotate" } }, async (req, reply) => {
    const a = requireOrg(req);
    const { id, keyId } = parse(KeyParams, req.params, "params");
    const body = parse(RotateGatewayKeyInput, req.body ?? {});
    const out = await database.withOrg(a.orgId, async (tx) => {
      await access(tx, a, id);
      const [old] = await tx.select().from(gatewayKeys).where(and(eq(gatewayKeys.orgId, a.orgId), eq(gatewayKeys.hireId, id), eq(gatewayKeys.id, keyId),
        isAdmin(a.role) ? undefined : eq(gatewayKeys.createdBy, a.userId))).for("update").limit(1);
      if (!old || old.status !== "active") throw notFound("Active key");
      const c = await createGatewayKey(tx, { orgId: a.orgId, hireId: id, userId: a.userId, label: old.label, ipAllowlist: old.ipAllowlist, rateLimitPerMin: old.rateLimitPerMin, rotatedFrom: old.id });
      // Grace window: the old key keeps working until expires_at, then reads as revoked.
      const until = new Date(Date.now() + body.graceMinutes * 60_000);
      await tx.update(gatewayKeys).set(body.graceMinutes === 0
        ? { status: "revoked", revokedAt: new Date(), revokedBy: a.userId }
        : { expiresAt: until }).where(eq(gatewayKeys.id, old.id));
      await writeAudit(tx, { orgId: a.orgId, actorUserId: a.userId, action: "gateway.key.rotate", targetType: "gateway_key", targetId: old.id, ip: req.ip, data: { hireId: id, newKeyId: c.row.id, graceMinutes: body.graceMinutes } });
      return c;
    });
    req.audit = { skip: true };
    reply.status(201);
    return { key: out.key, shownOnce: true, gatewayKey: keyOut(out.row), endpoints: endpoints(req) };
  });

  app.post("/v1/hires/:id/gateway-keys/:keyId/revoke", { config: { permission: "hires.request", action: "gateway.key.revoke" } }, async (req) => {
    const a = requireOrg(req);
    const { id, keyId } = parse(KeyParams, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      await access(tx, a, id);
      const [k] = await tx.update(gatewayKeys).set({ status: "revoked", revokedAt: new Date(), revokedBy: a.userId })
        .where(and(eq(gatewayKeys.orgId, a.orgId), eq(gatewayKeys.hireId, id), eq(gatewayKeys.id, keyId), isAdmin(a.role) ? undefined : eq(gatewayKeys.createdBy, a.userId))).returning();
      if (!k) throw notFound("Key");
      req.audit = { targetType: "gateway_key", targetId: keyId, data: { hireId: id, prefix: k.prefix } };
      return { gatewayKey: keyOut(k) };
    });
  });

  // Admin overview: every key in the org (revoke through the hire route above).
  app.get("/v1/gateway/keys", { config: { permission: "hires.create" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select({ k: gatewayKeys, who: users.name, hire: hires.displayName }).from(gatewayKeys)
        .innerJoin(hires, eq(hires.id, gatewayKeys.hireId)).leftJoin(users, eq(users.id, gatewayKeys.createdBy))
        .where(eq(gatewayKeys.orgId, a.orgId)).orderBy(desc(gatewayKeys.createdAt)).limit(200);
      return { keys: rows.map((r) => ({ ...keyOut(r.k, r.who), hireName: r.hire })) };
    });
  });
}
