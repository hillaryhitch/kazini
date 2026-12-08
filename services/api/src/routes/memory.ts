import type { FastifyInstance } from "fastify";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { MemoryNamespace, MemoryPolicy, MemoryScope, MemoryStatus, MemoryStrategy, Uuid } from "@kazini/shared";
import { memoryRecords } from "../db/schema.js";
import type { OrgAuth } from "../lib/context.js";
import { requireOrg } from "../lib/auth.js";
import { AppError, forbidden, notFound, parse } from "../lib/errors.js";
import { decodeCursor, keyset, keysetOrder, PageQuery, toPage } from "../lib/pagination.js";
import { memoryOut } from "../lib/serialize.js";
import { forgetUser, getMemoryPolicy, searchMemory, setMemoryPolicy, softDeleteWhere } from "../lib/memory.js";
import { screenMemory } from "../lib/memory-guard.js";
import { writeAudit } from "../lib/audit.js";

const isAdmin = (a: OrgAuth) => a.role === "owner" || a.role === "admin";
const isManager = (a: OrgAuth) => isAdmin(a) || a.role === "manager";

/** Personal user/* memories are visible only to that user or org admins. */
const visibilitySql = (a: OrgAuth): SQL | undefined => (isAdmin(a) ? undefined : sql`(m.scope <> 'user' or m.scope_id = ${a.userId}::uuid)`);
const visibilityDrizzle = (a: OrgAuth): SQL | undefined =>
  isAdmin(a) ? undefined : sql`(${memoryRecords.scope} <> 'user' or ${memoryRecords.scopeId} = ${a.userId}::uuid)`;
const canSee = (a: OrgAuth, m: { scope: string; scopeId: string | null }) => isAdmin(a) || m.scope !== "user" || m.scopeId === a.userId;
const isOthersPersonal = (a: OrgAuth, m: { scope: string; scopeId: string | null }) => m.scope === "user" && m.scopeId !== a.userId;

export async function memoryRoutes(app: FastifyInstance) {
  const { database, config, embedder } = app.kz;
  const deps = { config, embedder };

  app.get("/v1/memory", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const q = parse(PageQuery.extend({
      namespace: MemoryNamespace.optional(), scope: MemoryScope.optional(), scopeId: Uuid.optional(), strategy: MemoryStrategy.optional(),
      q: z.string().trim().min(1).max(500).optional(), status: MemoryStatus.default("active"),
    }), req.query, "query");
    if (q.namespace?.startsWith("user/") && !isAdmin(a) && q.namespace !== `user/${a.userId}`) throw forbidden("Personal memories are private");
    if (q.scope === "user" && q.scopeId && q.scopeId !== a.userId && !isAdmin(a)) throw forbidden("Personal memories are private");
    return database.withOrg(a.orgId, async (tx) => {
      const personalRead = isAdmin(a) && (q.namespace?.startsWith("user/") || q.scope === "user") && q.namespace !== `user/${a.userId}`;
      if (personalRead) {
        await writeAudit(tx, { orgId: a.orgId, actorUserId: a.userId, action: "memory.read_personal", targetType: "memory_namespace", targetId: q.namespace ?? `user/${q.scopeId ?? "*"}`, ip: req.ip });
      }
      if (q.q) {
        const filters: SQL[] = [];
        if (q.scope) filters.push(sql`m.scope = ${q.scope}`);
        if (q.scopeId) filters.push(sql`m.scope_id = ${q.scopeId}::uuid`);
        if (q.strategy) filters.push(sql`m.strategy = ${q.strategy}`);
        const vis = visibilitySql(a);
        if (vis) filters.push(vis);
        let namespaces = q.namespace ? [q.namespace] : [];
        if (!q.namespace) {
          const rows = await tx.execute<{ namespace: string }>(sql`select distinct namespace from memory_records m where m.org_id = ${a.orgId} and m.status = ${q.status}${vis ? sql` and ${vis}` : sql``} limit 500`);
          namespaces = rows.map((r) => r.namespace);
        }
        const results = await searchMemory(tx, deps, a.orgId, {
          namespaces, query: q.q, topK: q.limit, status: q.status, touch: false,
          extraWhere: filters.length ? sql.join(filters, sql` and `) : undefined,
        });
        return { items: results, nextCursor: null };
      }
      const rows = await tx.select().from(memoryRecords).where(and(
        eq(memoryRecords.orgId, a.orgId), eq(memoryRecords.status, q.status),
        q.namespace ? eq(memoryRecords.namespace, q.namespace) : undefined, q.scope ? eq(memoryRecords.scope, q.scope) : undefined,
        q.scopeId ? eq(memoryRecords.scopeId, q.scopeId) : undefined, q.strategy ? eq(memoryRecords.strategy, q.strategy) : undefined,
        visibilityDrizzle(a), keyset(memoryRecords.createdAt, memoryRecords.id, decodeCursor(q.cursor)),
      )).orderBy(...keysetOrder(memoryRecords.createdAt, memoryRecords.id)).limit(q.limit + 1);
      return toPage(rows, q.limit, memoryOut);
    });
  });

  app.get("/v1/memory/health", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => {
      const byNs = await tx.execute<{ scope: string; namespace: string; n: number }>(sql`
        select scope, namespace, count(*)::int n from memory_records where org_id = ${a.orgId} and status = 'active' group by 1, 2 order by n desc limit 200`);
      const byStrategy = await tx.execute<{ strategy: string; n: number }>(sql`
        select strategy, count(*)::int n from memory_records where org_id = ${a.orgId} and status = 'active' group by 1`);
      const byTrust = await tx.execute<{ trust: string; n: number }>(sql`
        select trust, count(*)::int n from memory_records where org_id = ${a.orgId} and status = 'active' group by 1`);
      const [c] = await tx.execute<Record<string, number>>(sql`
        select
          count(*) filter (where status = 'active')::int active,
          count(*) filter (where status = 'superseded')::int superseded,
          count(*) filter (where status = 'deleted')::int deleted,
          count(*) filter (where status = 'active' and coalesce(last_accessed_at, created_at) < now() - interval '90 days')::int stale,
          count(*) filter (where status = 'active' and expires_at is not null and expires_at < now() + interval '7 days')::int expiring_soon
        from memory_records where org_id = ${a.orgId}`);
      const [dups] = await tx.execute<{ n: number }>(sql`
        select count(*)::int n from memory_records x
        where x.org_id = ${a.orgId} and x.status = 'active' and x.embedding is not null and exists (
          select 1 from memory_records y where y.org_id = x.org_id and y.namespace = x.namespace and y.status = 'active'
            and y.id > x.id and y.embedding is not null and 1 - (y.embedding <=> x.embedding) >= ${config.MEMORY_DEDUPE_THRESHOLD})`);
      const red = await tx.execute<{ kind: string; n: number }>(sql`
        select r.key kind, sum(r.value::int)::int n from memory_records m, jsonb_each_text(coalesce(m.metadata->'redactions', '{}'::jsonb)) r
        where m.org_id = ${a.orgId} group by 1 order by 2 desc`);
      const [ev] = await tx.execute<{ n: number; sessions: number; tokens: number }>(sql`
        select count(*)::int n, count(distinct session_id)::int sessions, coalesce(sum(token_estimate),0)::bigint tokens from memory_events where org_id = ${a.orgId} and expires_at > now()`);
      const [purge] = await tx.execute<{ at: string | null }>(sql`select max(at) at from memory_purge_log`);
      const policy = await getMemoryPolicy(tx, a.orgId);
      const n = (k: string) => Number(c?.[k] ?? 0);
      return {
        policy,
        totals: { active: n("active"), superseded: n("superseded"), deleted: n("deleted"), stale: n("stale"), expiringSoon: n("expiring_soon"), nearDuplicates: Number(dups?.n ?? 0) },
        byNamespace: byNs.filter((r) => isAdmin(a) || r.scope !== "user" || r.namespace === `user/${a.userId}`).map((r) => ({ namespace: r.namespace, scope: r.scope, count: Number(r.n) })),
        byStrategy: Object.fromEntries(byStrategy.map((r) => [r.strategy, Number(r.n)])),
        byTrust: Object.fromEntries(byTrust.map((r) => [r.trust, Number(r.n)])),
        redactions: Object.fromEntries(red.map((r) => [r.kind, Number(r.n)])),
        shortTerm: { events: Number(ev?.n ?? 0), sessions: Number(ev?.sessions ?? 0), tokens: Number(ev?.tokens ?? 0) },
        lastPurgeAt: purge?.at ? new Date(purge.at).toISOString() : null,
        generatedAt: new Date().toISOString(),
      };
    });
  });

  app.get("/v1/memory/policy", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    return { policy: await database.withOrg(a.orgId, (tx) => getMemoryPolicy(tx, a.orgId)) };
  });

  app.patch("/v1/memory/policy", { config: { permission: "org.manage", action: "memory.policy.update" } }, async (req) => {
    const a = requireOrg(req);
    const body = parse(z.object({
      enabled: z.boolean().optional(), shortTermTtlDays: z.number().int().min(1).max(3650).optional(),
      longTermTtlDays: z.number().int().min(1).max(3650).nullable().optional(), allowPersonalData: z.boolean().optional(),
    }).strict(), req.body);
    const policy = await database.withOrg(a.orgId, (tx) => setMemoryPolicy(tx, a.orgId, body));
    req.audit = { targetType: "memory_policy", targetId: a.orgId, data: { fields: Object.keys(body) } };
    return { policy: MemoryPolicy.parse(policy) };
  });

  app.post("/v1/memory/forget-user", { config: { permission: "org.manage", action: "memory.forget_user" } }, async (req) => {
    const a = requireOrg(req);
    const { userId } = parse(z.object({ userId: Uuid }), req.body);
    const r = await database.withOrg(a.orgId, (tx) => forgetUser(tx, a.orgId, userId));
    req.audit = { targetType: "user", targetId: userId, data: r };
    return { ok: true, ...r, hardPurgeAfterDays: 7 };
  });

  app.delete("/v1/memory", { config: { permission: "org.manage", action: "memory.forget_namespace" } }, async (req) => {
    const a = requireOrg(req);
    const { namespace } = parse(z.object({ namespace: MemoryNamespace }), req.query, "query");
    const n = await database.withOrg(a.orgId, (tx) => softDeleteWhere(tx, a.orgId, sql`namespace = ${namespace}`));
    req.audit = { targetType: "memory_namespace", targetId: namespace, data: { deleted: n } };
    return { ok: true, deleted: n, hardPurgeAfterDays: 7 };
  });

  const IdParam = z.object({ id: Uuid });
  const load = async (tx: Parameters<Parameters<typeof database.withOrg>[1]>[0], a: OrgAuth, id: string) => {
    const [m] = await tx.select().from(memoryRecords).where(and(eq(memoryRecords.orgId, a.orgId), eq(memoryRecords.id, id))).limit(1);
    if (!m || !canSee(a, m)) throw notFound("Memory");
    return m;
  };

  app.get("/v1/memory/:id", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const m = await load(tx, a, id);
      if (isOthersPersonal(a, m)) await writeAudit(tx, { orgId: a.orgId, actorUserId: a.userId, action: "memory.read_personal", targetType: "memory_record", targetId: id, ip: req.ip });
      const [sup] = m.supersededBy ? await tx.select().from(memoryRecords).where(and(eq(memoryRecords.orgId, a.orgId), eq(memoryRecords.id, m.supersededBy))).limit(1) : [];
      return { memory: memoryOut(m), supersededByRecord: sup && canSee(a, sup) ? memoryOut(sup) : null };
    });
  });

  app.patch("/v1/memory/:id", { config: { permission: "hires.manage", action: "memory.update" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(z.object({ content: z.string().trim().min(1).max(4000).optional(), importance: z.number().min(0).max(1).optional(), status: MemoryStatus.optional() }).strict(), req.body);
    return database.withOrg(a.orgId, async (tx) => {
      const m = await load(tx, a, id);
      if (isOthersPersonal(a, m) && !isAdmin(a)) throw forbidden();
      const patch: Partial<typeof memoryRecords.$inferInsert> = {};
      if (body.content !== undefined) {
        const policy = await getMemoryPolicy(tx, a.orgId);
        const s = screenMemory(body.content, { allowPersonalData: policy.allowPersonalData });
        if (!s.ok) throw new AppError(422, "memory_rejected", `Memory rejected: ${s.reason}`);
        const [vec] = await embedder.embed([s.content]);
        patch.content = s.content;
        patch.embedding = vec;
        patch.trust = "verified"; // human-edited
        patch.metadata = { ...m.metadata, editedBy: a.userId, ...(Object.keys(s.redactions).length ? { redactions: s.redactions } : {}) };
      }
      if (body.importance !== undefined) patch.importance = body.importance;
      if (body.status) { patch.status = body.status; patch.deletedAt = body.status === "deleted" ? new Date() : null; }
      const [row] = await tx.update(memoryRecords).set(patch).where(and(eq(memoryRecords.orgId, a.orgId), eq(memoryRecords.id, id))).returning();
      req.audit = { targetType: "memory_record", targetId: id, data: { fields: Object.keys(body) } };
      return { memory: memoryOut(row!) };
    });
  });

  app.delete("/v1/memory/:id", { config: { permission: "read", action: "memory.delete" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    await database.withOrg(a.orgId, async (tx) => {
      const m = await load(tx, a, id);
      const ownPersonal = m.scope === "user" && m.scopeId === a.userId;
      if (!ownPersonal && !isManager(a)) throw forbidden("Only managers and admins can delete shared memories");
      await softDeleteWhere(tx, a.orgId, sql`id = ${id}::uuid`);
    });
    req.audit = { targetType: "memory_record", targetId: id };
    return { ok: true, hardPurgeAfterDays: 7 };
  });
}
