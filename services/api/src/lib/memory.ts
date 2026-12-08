/**
 * Agent memory service (§14): short-term session events, long-term records with governance checks,
 * hybrid retrieval, policy and right-to-forget. All functions take an org-bound transaction.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import { MemoryPolicy, type MemoryRecordInput, type MemorySearchResult } from "@kazini/shared";
import type { Tx } from "../db/client.js";
import { divisions, hires, memberships, memoryEvents, memoryRecords, orgs, runs, workflows } from "../db/schema.js";
import type { AppConfig } from "../config.js";
import type { Embedder } from "./embeddings.js";
import { toVectorLiteral } from "./embeddings.js";
import { contradicts, normalise, redactSecretsInTranscript, screenMemory, type Redactions } from "./memory-guard.js";
import { writeAudit } from "./audit.js";

export type MemoryPolicyT = ReturnType<typeof MemoryPolicy.parse>;

export async function getMemoryPolicy(tx: Tx, orgId: string): Promise<MemoryPolicyT> {
  const [o] = await tx.select({ settings: orgs.settings }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  const raw = (o?.settings as { memory?: unknown } | undefined)?.memory ?? {};
  const parsed = MemoryPolicy.safeParse(raw);
  return parsed.success ? parsed.data : MemoryPolicy.parse({});
}

export async function setMemoryPolicy(tx: Tx, orgId: string, patch: Partial<MemoryPolicyT>): Promise<MemoryPolicyT> {
  const current = await getMemoryPolicy(tx, orgId);
  const next = MemoryPolicy.parse({ ...current, ...patch });
  await tx.update(orgs)
    .set({ settings: sql`jsonb_set(coalesce(${orgs.settings}, '{}'::jsonb), '{memory}', ${JSON.stringify(next)}::jsonb, true)` })
    .where(eq(orgs.id, orgId));
  return next;
}

const parseNs = (ns: string) => {
  const i = ns.indexOf("/");
  return { scope: ns.slice(0, i) as MemoryRecordInput["scope"], id: ns.slice(i + 1) };
};

/** Verify that every namespace refers to an entity in this org. Returns the set of invalid namespaces. */
export async function invalidNamespaces(tx: Tx, orgId: string, namespaces: string[]): Promise<Set<string>> {
  const bad = new Set<string>();
  for (const ns of new Set(namespaces)) {
    const { scope, id } = parseNs(ns);
    let ok = false;
    if (scope === "org") ok = id === orgId;
    else if (scope === "hire") ok = (await tx.select({ id: hires.id }).from(hires).where(and(eq(hires.orgId, orgId), eq(hires.id, id))).limit(1)).length > 0;
    else if (scope === "division") ok = (await tx.select({ id: divisions.id }).from(divisions).where(and(eq(divisions.orgId, orgId), eq(divisions.id, id))).limit(1)).length > 0;
    else if (scope === "workflow") ok = (await tx.select({ id: workflows.id }).from(workflows).where(and(eq(workflows.orgId, orgId), eq(workflows.id, id))).limit(1)).length > 0;
    else if (scope === "user") ok = (await tx.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.orgId, orgId), eq(memberships.userId, id))).limit(1)).length > 0;
    if (!ok) bad.add(ns);
  }
  return bad;
}

// ---------------------------------------------------------------------------
// Short-term memory
// ---------------------------------------------------------------------------
export async function appendMemoryEvents(
  tx: Tx, orgId: string, p: { sessionId: string; hireId?: string; events: Array<{ role: string; content: string; tokenEstimate: number }> },
): Promise<{ written: number; firstSeq: number | null; lastSeq: number | null; redactions: number; skipped?: string }> {
  const policy = await getMemoryPolicy(tx, orgId);
  if (!policy.enabled) return { written: 0, firstSeq: null, lastSeq: null, redactions: 0, skipped: "memory_disabled" };
  const n = p.events.length;
  const [r] = await tx.update(runs).set({ memorySeq: sql`${runs.memorySeq} + ${n}` })
    .where(and(eq(runs.orgId, orgId), eq(runs.id, p.sessionId))).returning({ seq: runs.memorySeq });
  if (!r) throw Object.assign(new Error("session not found"), { notFound: true });
  const first = r.seq - n + 1;
  const expiresAt = new Date(Date.now() + policy.shortTermTtlDays * 86400_000);
  let redactions = 0;
  await tx.insert(memoryEvents).values(p.events.map((e, i) => {
    const red = redactSecretsInTranscript(e.content);
    redactions += red.redactions;
    return {
      orgId, sessionId: p.sessionId, hireId: p.hireId ?? null, role: e.role as "user",
      content: red.content, tokenEstimate: e.tokenEstimate, seq: first + i, expiresAt,
    };
  }));
  return { written: n, firstSeq: first, lastSeq: r.seq, redactions };
}

// ---------------------------------------------------------------------------
// Long-term memory writes (all §14.4 checks)
// ---------------------------------------------------------------------------
export interface WriteResult {
  written: number; merged: number; superseded: number;
  rejected: Array<{ index: number; reason: string }>;
  ids: string[];
}
export interface WriteActor { userId?: string | null; hireId?: string | null; ip?: string | null; via: "internal" | "public" | "seed" }

export async function writeMemoryRecords(
  tx: Tx, deps: { config: AppConfig; embedder: Embedder }, orgId: string, records: MemoryRecordInput[], actor: WriteActor,
): Promise<WriteResult> {
  const result: WriteResult = { written: 0, merged: 0, superseded: 0, rejected: [], ids: [] };
  const policy = await getMemoryPolicy(tx, orgId);
  if (!policy.enabled) {
    records.forEach((_, index) => result.rejected.push({ index, reason: "memory_disabled" }));
    return result;
  }
  const badNs = await invalidNamespaces(tx, orgId, records.map((r) => r.namespace));

  // 1. Validate + screen.
  type Prepared = { index: number; rec: MemoryRecordInput; content: string; redactions: Redactions; embedding?: number[] };
  const prepared: Prepared[] = [];
  records.forEach((rec, index) => {
    const { scope, id } = parseNs(rec.namespace);
    if (scope !== rec.scope || (rec.scopeId !== null && rec.scopeId !== id) || (rec.scopeId === null && scope !== "org")) {
      result.rejected.push({ index, reason: "namespace_scope_mismatch" }); return;
    }
    if (badNs.has(rec.namespace)) { result.rejected.push({ index, reason: "namespace_not_in_org" }); return; }
    if (rec.embedding && rec.embedding.length !== deps.config.MEMORY_EMBED_DIM) {
      result.rejected.push({ index, reason: "embedding_dimension_mismatch" }); return;
    }
    const s = screenMemory(rec.content, { allowPersonalData: policy.allowPersonalData });
    if (!s.ok) { result.rejected.push({ index, reason: s.reason }); return; }
    const redacted = Object.keys(s.redactions).length > 0;
    // Never keep a caller-supplied embedding computed over content we redacted.
    prepared.push({ index, rec, content: s.content, redactions: s.redactions, embedding: redacted ? undefined : rec.embedding });
  });

  // 2. Embeddings for anything missing.
  const need = prepared.filter((p) => !p.embedding);
  if (need.length) {
    try {
      const vecs = await deps.embedder.embed(need.map((p) => p.content));
      need.forEach((p, i) => { p.embedding = vecs[i]; });
    } catch {
      for (const p of need) result.rejected.push({ index: p.index, reason: "embedding_failed" });
    }
  }

  const expiresAt = policy.longTermTtlDays ? new Date(Date.now() + policy.longTermTtlDays * 86400_000) : null;
  for (const p of prepared) {
    if (!p.embedding) continue;
    const vec = toVectorLiteral(p.embedding);
    // Poisoning guard: unverified memories are capped in importance.
    const trust = p.rec.trust;
    const importance = trust === "unverified" ? Math.min(p.rec.importance, 0.6) : p.rec.importance;

    const [near] = await tx.execute<{ id: string; content: string; importance: number; confidence: number; trust: string; metadata: Record<string, unknown>; sim: number }>(sql`
      select id, content, importance, confidence, trust, metadata, 1 - (embedding <=> ${vec}::vector) as sim
      from memory_records
      where org_id = ${orgId} and namespace = ${p.rec.namespace} and status = 'active' and embedding is not null
      order by embedding <=> ${vec}::vector
      limit 1`);
    const sim = near ? Number(near.sim) : -1;

    if (near && sim >= deps.config.MEMORY_DEDUPE_THRESHOLD && !contradicts(near.content, p.content)) {
      // Merge: keep verified content when the newcomer is unverified; otherwise take the newer wording.
      const keepOld = near.trust === "verified" && trust === "unverified";
      const sameText = normalise(near.content) === normalise(p.content);
      const md = near.metadata ?? {};
      const mergedRed: Redactions = { ...((md.redactions as Redactions) ?? {}) };
      for (const [k, v] of Object.entries(p.redactions)) mergedRed[k] = (mergedRed[k] ?? 0) + v;
      await tx.update(memoryRecords).set({
        content: keepOld || sameText ? near.content : p.content,
        embedding: keepOld || sameText ? undefined : p.embedding,
        importance: Math.max(Number(near.importance), importance),
        confidence: Math.max(Number(near.confidence), p.rec.confidence),
        trust: near.trust === "verified" || trust === "verified" ? "verified" : "unverified",
        metadata: { ...md, redactions: mergedRed, mergedCount: Number(md.mergedCount ?? 0) + 1, lastMergedFrom: p.rec.source },
        expiresAt,
      }).where(and(eq(memoryRecords.orgId, orgId), eq(memoryRecords.id, near.id)));
      result.merged++;
      result.ids.push(near.id);
      continue;
    }

    const conflicting = near && sim >= deps.config.MEMORY_SUPERSEDE_THRESHOLD && contradicts(near.content, p.content);
    if (conflicting && near.trust === "verified" && trust === "unverified") {
      result.rejected.push({ index: p.index, reason: "conflicts_with_verified_memory" });
      continue;
    }
    const [row] = await tx.insert(memoryRecords).values({
      orgId, namespace: p.rec.namespace, scope: p.rec.scope, scopeId: p.rec.scopeId, strategy: p.rec.strategy,
      content: p.content, embedding: p.embedding, importance, confidence: p.rec.confidence, trust,
      source: { ...p.rec.source, ...(actor.userId && p.rec.source.kind === "human" ? { userId: actor.userId } : {}) },
      metadata: Object.keys(p.redactions).length ? { redactions: p.redactions } : {},
      expiresAt,
    }).returning({ id: memoryRecords.id });
    result.written++;
    result.ids.push(row!.id);
    if (conflicting) {
      await tx.update(memoryRecords).set({ status: "superseded", supersededBy: row!.id })
        .where(and(eq(memoryRecords.orgId, orgId), eq(memoryRecords.id, near.id)));
      result.superseded++;
    }
  }

  await writeAudit(tx, {
    orgId, actorUserId: actor.userId ?? null, actorHireId: actor.hireId ?? null, ip: actor.ip ?? null,
    action: "memory.write", targetType: "memory_record", targetId: result.ids[0] ?? null,
    data: {
      via: actor.via, written: result.written, merged: result.merged, superseded: result.superseded,
      rejected: result.rejected.map((r) => r.reason), namespaces: [...new Set(records.map((r) => r.namespace))],
    },
  });
  return result;
}

// ---------------------------------------------------------------------------
// Hybrid retrieval
// ---------------------------------------------------------------------------
export interface SearchOpts {
  namespaces: string[]; query: string; embedding?: number[]; topK?: number; includeSession?: string;
  /** Extra SQL filter (public browse); applied to memory_records m. */
  extraWhere?: SQL;
  status?: "active" | "superseded" | "deleted";
  touch?: boolean;
}

export async function searchMemory(
  tx: Tx, deps: { config: AppConfig; embedder: Embedder }, orgId: string, o: SearchOpts,
): Promise<MemorySearchResult[]> {
  const policy = await getMemoryPolicy(tx, orgId);
  if (!policy.enabled || o.namespaces.length === 0) return [];
  const k = o.topK ?? deps.config.MEMORY_TOP_K;
  let emb = o.embedding && o.embedding.length === deps.config.MEMORY_EMBED_DIM ? o.embedding : undefined;
  if (!emb) {
    try { [emb] = await deps.embedder.embed([o.query]); } catch { emb = undefined; } // keyword-only fallback
  }
  const vec = emb ? toVectorLiteral(emb) : null;
  const hl = deps.config.MEMORY_RECENCY_HALF_LIFE_DAYS;
  const status = o.status ?? "active";
  const nsList = sql.join(o.namespaces.map((n) => sql`${n}`), sql`, `);
  const base = sql`m.org_id = ${orgId} and m.namespace in (${nsList}) and m.status = ${status}
    and (m.expires_at is null or m.expires_at > now())${o.extraWhere ? sql` and ${o.extraWhere}` : sql``}`;
  await tx.execute(sql`select set_config('pg_trgm.word_similarity_threshold', '0.15', true)`);
  const cosine = vec ? sql`greatest(0, coalesce(1 - (m.embedding <=> ${vec}::vector), 0))` : sql`0`;
  const rows = await tx.execute<{ id: string; namespace: string; strategy: string; content: string; trust: string; created_at: string; score: number }>(sql`
    with cand as (
      ${vec ? sql`(select m.id from memory_records m where ${base} and m.embedding is not null
         order by m.embedding <=> ${vec}::vector limit 200) union` : sql``}
      (select m.id from memory_records m where ${base} and ${o.query} <% m.content limit 200)
    )
    select m.id, m.namespace, m.strategy, m.content, m.trust, m.created_at,
      ( 0.65 * ${cosine}
      + 0.20 * word_similarity(${o.query}, m.content)
      + 0.10 * power(0.5, extract(epoch from (now() - m.updated_at)) / 86400.0 / ${hl})
      + 0.05 * m.importance ) as score
    from memory_records m join cand c on c.id = m.id
    order by score desc, m.created_at desc
    limit ${k}`);

  const results: MemorySearchResult[] = rows.map((r) => ({
    id: r.id, namespace: r.namespace, strategy: r.strategy as MemorySearchResult["strategy"], content: r.content,
    score: Math.round(Number(r.score) * 10000) / 10000, trust: r.trust as "verified" | "unverified",
    createdAt: new Date(r.created_at).toISOString(),
  }));

  if (o.includeSession) {
    // Session (short-term) turns: keyword relevance only, scored on the same 0..1 scale
    // (0.85·keyword + 0.1·recency≈1 + 0.05·0.5 neutral importance).
    const ev = await tx.execute<{ id: string; content: string; role: string; created_at: string; ws: number }>(sql`
      select e.id, e.content, e.role, e.created_at, word_similarity(${o.query}, e.content) as ws
      from memory_events e
      where e.org_id = ${orgId} and e.session_id = ${o.includeSession} and e.expires_at > now()
        and ${o.query} <% e.content
      order by ws desc, e.seq desc limit ${k}`);
    for (const e of ev) {
      results.push({
        id: e.id, namespace: `session/${o.includeSession}`, strategy: "session", content: e.content.slice(0, 4000),
        score: Math.round((0.85 * Number(e.ws) + 0.1 + 0.025) * 10000) / 10000,
        trust: e.role === "tool" ? "unverified" : "verified", createdAt: new Date(e.created_at).toISOString(),
      });
    }
    results.sort((a, b) => b.score - a.score);
    results.splice(k);
  }

  const recIds = results.filter((r) => r.strategy !== "session").map((r) => r.id);
  if (o.touch !== false && recIds.length) {
    await tx.execute(sql`update memory_records set last_accessed_at = now(), access_count = access_count + 1
      where org_id = ${orgId} and id in (${sql.join(recIds.map((id) => sql`${id}::uuid`), sql`, `)})`);
  }
  return results;
}

// ---------------------------------------------------------------------------
// Namespaces an agent is entitled to (computed server-side, never by the model)
// ---------------------------------------------------------------------------
export function entitledNamespaces(p: { orgId: string; hireId?: string | null; divisionId?: string | null; userId?: string | null; workflowId?: string | null }): string[] {
  const ns: string[] = [];
  if (p.hireId) ns.push(`hire/${p.hireId}`);
  if (p.divisionId) ns.push(`division/${p.divisionId}`);
  if (p.workflowId) ns.push(`workflow/${p.workflowId}`);
  ns.push(`org/${p.orgId}`);
  if (p.userId) ns.push(`user/${p.userId}`);
  return ns;
}

// ---------------------------------------------------------------------------
// Forget
// ---------------------------------------------------------------------------
export async function softDeleteWhere(tx: Tx, orgId: string, where: SQL): Promise<number> {
  const rows = await tx.execute<{ id: string }>(sql`
    update memory_records set status = 'deleted', deleted_at = now()
    where org_id = ${orgId} and status <> 'deleted' and ${where} returning id`);
  return rows.length;
}

export async function forgetUser(tx: Tx, orgId: string, userId: string): Promise<{ recordsDeleted: number; sessionEventsDeleted: number }> {
  const recordsDeleted = await softDeleteWhere(tx, orgId, sql`(
      namespace = ${`user/${userId}`}
      or source->>'userId' = ${userId}
      or (source->>'runId') in (select id::text from runs where org_id = ${orgId} and triggered_by = ${userId}::uuid)
    )`);
  // Short-term transcripts of that user's sessions are hard-deleted immediately.
  const ev = await tx.execute<{ id: string }>(sql`
    delete from memory_events where org_id = ${orgId}
      and session_id in (select id from runs where org_id = ${orgId} and triggered_by = ${userId}::uuid)
    returning id`);
  return { recordsDeleted, sessionEventsDeleted: ev.length };
}
