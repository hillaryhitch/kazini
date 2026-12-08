/**
 * Agent trail (ARCHITECTURE.md §15): append-only, hash-chained, partly encrypted record of agent behaviour.
 *
 * - Inserts are serialised per org with a transaction-scoped advisory lock, so seq is gap-free and the
 *   chain is linear: hash = sha256(prev_hash || canonical_json({seq, run_id, kind, summary, data,
 *   sealed_digest, created_at})), sealed_digest = sha256(ciphertext) hex (null without sensitive data).
 * - `sensitive` is sealed with the vault (AES-256-GCM, AAD "<org_id>|<id>"); `summary` is PII/secret
 *   screened; `data`/`sensitive` have secret-looking keys and values stripped before storage.
 * - The same canonicalJson/entryHash functions are used by insert and verify.
 */
import { createHash, randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { TrailKind } from "@kazini/shared";
import type { Executor } from "../db/client.js";
import type { Vault } from "./vault.js";
import { AppError } from "./errors.js";
import { canonicalise, redactPii, redactSecretsInTranscript } from "./memory-guard.js";

export const GENESIS_HASH = "0".repeat(64);
/** First key of the two-int advisory lock used for per-org trail serialisation (must match the SQL purge function). */
export const TRAIL_LOCK_NS = 7215;
export const SUMMARY_MAX = 500;

export type TrailActorT = "agent" | "human" | "system";
export interface TrailInsert {
  runId: string | null;
  kind: TrailKind;
  actor: TrailActorT;
  summary: string;
  data?: Record<string, unknown>;
  sensitive?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Canonical JSON + hashing (shared by insert and verify)
// ---------------------------------------------------------------------------
/** Deterministic JSON: object keys sorted (UTF-16 order), undefined/functions dropped, non-finite numbers -> null. */
export function canonicalJson(v: unknown): string {
  if (v === null || v === undefined) return "null";
  switch (typeof v) {
    case "number": return Number.isFinite(v) ? JSON.stringify(v) : "null";
    case "boolean": return v ? "true" : "false";
    case "string": return JSON.stringify(v);
    case "bigint": return JSON.stringify(v.toString());
    case "object": {
      if (v instanceof Date) return JSON.stringify(v.toISOString());
      if (Array.isArray(v)) return `[${v.map((x) => (x === undefined || typeof x === "function" || typeof x === "symbol" ? "null" : canonicalJson(x))).join(",")}]`;
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o).filter((k) => o[k] !== undefined && typeof o[k] !== "function" && typeof o[k] !== "symbol").sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
    }
    default: return "null";
  }
}

export interface HashInput {
  orgId: string;
  actor: string;
  rootRunId: string | null;
  hireId: string | null;
  divisionId: string | null;
  workflowId: string | null;
  seq: number;
  runId: string | null;
  kind: string;
  summary: string;
  data: unknown;
  sealedDigest: string | null;
  createdAt: Date;
}
export const sha256Hex = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
export function entryHash(prevHash: string, e: HashInput): string {
  return sha256Hex(prevHash + canonicalJson({
    org_id: e.orgId, seq: e.seq, run_id: e.runId, root_run_id: e.rootRunId, hire_id: e.hireId, division_id: e.divisionId,
    workflow_id: e.workflowId, actor: e.actor, kind: e.kind, summary: e.summary, data: e.data,
    sealed_digest: e.sealedDigest, created_at: e.createdAt.toISOString(),
  }));
}

// ---------------------------------------------------------------------------
// Screening
// ---------------------------------------------------------------------------
const SECRET_KEY_SUFFIXES = [
  "password", "passwd", "passphrase", "passcode", "secret", "apikey", "authorization", "accesstoken", "refreshtoken", "idtoken",
  "authtoken", "bearertoken", "sessiontoken", "csrftoken", "privatekey", "cookie", "setcookie", "xkzinternaltoken", "clientsecret", "mpesapin",
];
const SECRET_KEY_EXACT = new Set(["token", "pin", "credential", "credentials", "auth", "secretkey", "accesskey", "signature", "otp"]);
/** True for keys whose value must never be stored (credential material). `credentialId`, `inputTokens` etc. are fine. */
export function isSecretKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!k) return false;
  if (SECRET_KEY_EXACT.has(k)) return true;
  return SECRET_KEY_SUFFIXES.some((s) => k.endsWith(s));
}
/** Free-text fields in `data` are PII-screened too (ids, hashes and metrics are not). */
const FREE_TEXT_KEYS = new Set(["rationale", "question", "answer", "comment", "reason", "error", "summary", "title", "message", "preview", "resultsummary", "inputsummary", "outputsummary", "goal", "note", "detail"]);

export interface ScreenStats { secretKeys: number; secretValues: number; pii: number }
const REDACTED = "[REDACTED]";

function cleanString(s: string): string {
  // jsonb rejects NUL and unpaired surrogates.
  return (s.replace(/\u0000/g, "") as unknown as { toWellFormed(): string }).toWellFormed();
}

function screenString(s: string, freeText: boolean, stats: ScreenStats): string {
  let c = cleanString(s);
  if (c.length >= 8) {
    const r = redactSecretsInTranscript(c);
    if (r.redactions) { stats.secretValues += r.redactions; c = r.content; }
  }
  if (freeText) {
    const p = redactPii(c, false);
    const n = Object.values(p.redactions).reduce((a, b) => a + b, 0);
    if (n) { stats.pii += n; c = p.content; }
  }
  return c;
}

/** Deep copy of JSON-ish data with secrets removed. Output is plain JSON (round-trips through jsonb unchanged). */
export function screenData(value: unknown, stats: ScreenStats = { secretKeys: 0, secretValues: 0, pii: 0 }, opts: { piiFreeText?: boolean } = {}): unknown {
  const walk = (v: unknown, key: string | null, depth: number): unknown => {
    if (v === null || v === undefined) return v === undefined ? undefined : null;
    if (depth > 24) return "[depth limit]";
    if (typeof v === "string") return screenString(v, opts.piiFreeText !== false && key !== null && FREE_TEXT_KEYS.has(key.toLowerCase()), stats);
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "boolean") return v;
    if (typeof v === "bigint") return v.toString();
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map((x) => { const r = walk(x, key, depth + 1); return r === undefined ? null : r; });
    if (typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (x === undefined || typeof x === "function" || typeof x === "symbol") continue;
        const ck = cleanString(k).slice(0, 200);
        if (isSecretKey(ck)) {
          if (x !== null && x !== "") { stats.secretKeys++; out[ck] = REDACTED; } else out[ck] = x;
          continue;
        }
        const r = walk(x, ck, depth + 1);
        if (r !== undefined) out[ck] = r;
      }
      return out;
    }
    return null;
  };
  return walk(value, null, 0);
}

/** One-line, PII/secret-screened, ≤500 chars. */
export function screenSummary(summary: string, stats: ScreenStats = { secretKeys: 0, secretValues: 0, pii: 0 }): string {
  let s = canonicalise(cleanString(summary)).replace(/\s+/g, " ").trim();
  s = screenString(s, true, stats);
  if (s.length > SUMMARY_MAX) s = s.slice(0, SUMMARY_MAX - 1) + "…";
  return s || "(no summary)";
}

/** drizzle+postgres-js returns timestamptz as text ("2026-01-01 10:00:00.123+00"); accept both. */
export function toDate(v: unknown): Date {
  if (v instanceof Date) return v;
  const d = new Date(String(v).replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00"));
  if (Number.isNaN(d.getTime())) throw new Error(`invalid timestamp from database: ${String(v)}`);
  return d;
}

export const trailAad = (orgId: string, id: string) => `${orgId}|${id}`;

// ---------------------------------------------------------------------------
// Append
// ---------------------------------------------------------------------------
interface RunAttribution { rootRunId: string; hireId: string | null; divisionId: string | null; workflowId: string | null }

const inList = (ids: string[]): SQL => sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `);

/** Resolve hire/division/workflow/root for each run id (all must belong to the org). */
export async function attributeRuns(ex: Executor, orgId: string, runIds: string[]): Promise<Map<string, RunAttribution>> {
  const out = new Map<string, RunAttribution>();
  const ids = [...new Set(runIds)];
  if (!ids.length) return out;
  const rows = await ex.execute<{ start_id: string; id: string; kind: string; ref_id: string; task_id: string | null; d: number }>(sql`
    with recursive chain as (
      select r.id as start_id, r.id, r.parent_run_id, r.kind, r.ref_id, r.task_id, 0 as d from runs r where r.org_id = ${orgId} and r.id in (${inList(ids)})
      union all
      select c.start_id, p.id, p.parent_run_id, p.kind, p.ref_id, p.task_id, c.d + 1 from runs p join chain c on p.id = c.parent_run_id
      where p.org_id = ${orgId} and c.d < 16)
    select start_id, id, kind, ref_id, task_id, d from chain order by start_id, d`);
  type ChainRow = (typeof rows)[number];
  const chains = new Map<string, ChainRow[]>();
  for (const r of rows) { const l = chains.get(r.start_id) ?? []; l.push(r); chains.set(r.start_id, l); }
  const missing = ids.filter((i) => !chains.has(i));
  if (missing.length) throw new AppError(400, "bad_request", "runId does not belong to this org");

  const agentRefs = [...new Set(rows.filter((r) => r.kind === "agent").map((r) => r.ref_id))];
  const divRefs = [...new Set(rows.filter((r) => r.kind === "division").map((r) => r.ref_id))];
  const taskIds = [...new Set(rows.filter((r) => r.task_id).map((r) => r.task_id!))];
  const hireDiv = new Map<string, string | null>();
  const divLead = new Map<string, string | null>();
  const taskDiv = new Map<string, string | null>();
  if (agentRefs.length) for (const h of await ex.execute<{ id: string; division_id: string | null }>(sql`select id, division_id from hires where org_id = ${orgId} and id in (${inList(agentRefs)})`)) hireDiv.set(h.id, h.division_id);
  if (divRefs.length) for (const d of await ex.execute<{ id: string; lead_hire_id: string | null }>(sql`select id, lead_hire_id from divisions where org_id = ${orgId} and id in (${inList(divRefs)})`)) divLead.set(d.id, d.lead_hire_id);
  if (taskIds.length) for (const t of await ex.execute<{ id: string; division_id: string | null }>(sql`select id, division_id from tasks where org_id = ${orgId} and id in (${inList(taskIds)})`)) taskDiv.set(t.id, t.division_id);

  for (const [start, chain] of chains) {
    const self = chain[0]!;
    const root = chain[chain.length - 1]!;
    let hireId: string | null = null;
    let divisionId: string | null = null;
    if (self.kind === "agent") {
      hireId = self.ref_id;
      divisionId = (self.task_id ? taskDiv.get(self.task_id) : null) ?? hireDiv.get(self.ref_id) ?? null;
    } else if (self.kind === "division") {
      divisionId = self.ref_id;
      hireId = divLead.get(self.ref_id) ?? null;
    }
    divisionId ??= chain.find((c) => c.kind === "division")?.ref_id ?? null;
    const workflowId = chain.find((c) => c.kind === "workflow")?.ref_id ?? null;
    out.set(start, { rootRunId: root.id, hireId, divisionId, workflowId });
  }
  return out;
}

export interface AppendResult { written: number; firstSeq: number | null; lastSeq: number | null; ids: string[] }

/**
 * Append entries to the org's chain inside the caller's org-bound transaction (RLS insert check).
 * `opts.now` lets tests and the seed write historic entries; created_at is never earlier than the previous entry.
 */
export async function appendTrail(ex: Executor, vault: Vault, orgId: string, entries: TrailInsert[], opts: { now?: Date } = {}): Promise<AppendResult> {
  if (!entries.length) return { written: 0, firstSeq: null, lastSeq: null, ids: [] };
  await ex.execute(sql`select pg_advisory_xact_lock(${TRAIL_LOCK_NS}::int4, hashtext(${orgId}))`);
  const attribution = await attributeRuns(ex, orgId, entries.map((e) => e.runId).filter((x): x is string => Boolean(x)));
  const [last] = await ex.execute<{ seq: string; hash: string; created_at: Date }>(sql`
    select seq::text as seq, hash, created_at from agent_trail where org_id = ${orgId} order by agent_trail.seq desc limit 1`);
  let seq = last ? Number(last.seq) : 0;
  let prev = last?.hash ?? GENESIS_HASH;
  // Millisecond precision so the timestamp read back is byte-identical in the hash.
  let at = new Date(Math.floor((opts.now ?? new Date()).getTime()));
  if (last && at.getTime() < toDate(last.created_at).getTime()) at = new Date(toDate(last.created_at).getTime());

  const rows: SQL[] = [];
  const ids: string[] = [];
  for (const e of entries) {
    const id = randomUUID();
    seq += 1;
    const stats: ScreenStats = { secretKeys: 0, secretValues: 0, pii: 0 };
    const summary = screenSummary(e.summary, stats);
    const data = JSON.parse(JSON.stringify(screenData(e.data ?? {}, stats) ?? {})) as Record<string, unknown>;
    let sealed: { ct: Buffer; iv: Buffer; tag: Buffer; keyId: string } | null = null;
    if (e.sensitive && Object.keys(e.sensitive).length) {
      const clean = screenData(e.sensitive, stats, { piiFreeText: false });
      const s = await vault.encrypt(JSON.stringify(clean), trailAad(orgId, id), orgId);
      sealed = { ct: Buffer.from(s.ciphertext, "base64"), iv: Buffer.from(s.iv, "base64"), tag: Buffer.from(s.tag, "base64"), keyId: s.keyId };
    }
    if (stats.secretKeys || stats.secretValues) data._redacted = { secretKeys: stats.secretKeys, secretValues: stats.secretValues };
    const sealedDigest = sealed ? sha256Hex(sealed.ct) : null;
    const a = e.runId ? attribution.get(e.runId) : undefined;
    const hash = entryHash(prev, {
      orgId, actor: e.actor, rootRunId: a?.rootRunId ?? null, hireId: a?.hireId ?? null, divisionId: a?.divisionId ?? null,
      workflowId: a?.workflowId ?? null, seq, runId: e.runId, kind: e.kind, summary, data, sealedDigest, createdAt: at,
    });
    rows.push(sql`(${id}::uuid, ${orgId}::uuid, ${seq}::int8, ${e.runId}::uuid, ${a?.rootRunId ?? null}::uuid, ${a?.hireId ?? null}::uuid,
      ${a?.divisionId ?? null}::uuid, ${a?.workflowId ?? null}::uuid, ${e.actor}, ${e.kind}, ${summary}, ${JSON.stringify(data)}::jsonb,
      ${sealed ? sealed.ct.toString("base64") : null}, ${sealed ? sealed.iv.toString("base64") : null}, ${sealed ? sealed.tag.toString("base64") : null},
      ${sealed?.keyId ?? null}, ${prev}, ${hash}, ${at.toISOString()}::timestamptz)`);
    ids.push(id);
    prev = hash;
  }
  // bytea columns are sent as base64 text and decoded server-side.
  await ex.execute(sql`
    insert into agent_trail (id, org_id, seq, run_id, root_run_id, hire_id, division_id, workflow_id, actor, kind, summary, data, sealed, iv, tag, key_id, prev_hash, hash, created_at)
    select v.id, v.org_id, v.seq, v.run_id, v.root_run_id, v.hire_id, v.division_id, v.workflow_id, v.actor, v.kind, v.summary, v.data,
      decode(v.sealed, 'base64'), decode(v.iv, 'base64'), decode(v.tag, 'base64'), v.key_id, v.prev_hash, v.hash, v.created_at
    from (values ${sql.join(rows, sql`, `)}) as v(id, org_id, seq, run_id, root_run_id, hire_id, division_id, workflow_id, actor, kind, summary, data, sealed, iv, tag, key_id, prev_hash, hash, created_at)`);
  return { written: entries.length, firstSeq: seq - entries.length + 1, lastSeq: seq, ids };
}

// ---------------------------------------------------------------------------
// Read helpers
// ---------------------------------------------------------------------------
export type TrailRow = {
  id: string; seq: string; run_id: string | null; root_run_id: string | null; hire_id: string | null; division_id: string | null;
  workflow_id: string | null; actor: TrailActorT; kind: string; summary: string; data: Record<string, unknown>; has_sensitive: boolean;
  prev_hash: string; hash: string; created_at: Date | string;
  [k: string]: unknown;
};
export const TRAIL_COLUMNS = sql`id, seq::text as seq, run_id, root_run_id, hire_id, division_id, workflow_id, actor, kind, summary, data,
  (sealed is not null) as has_sensitive, prev_hash, hash, created_at`;

export function trailOut(r: TrailRow) {
  return {
    id: r.id, seq: Number(r.seq), runId: r.run_id, rootRunId: r.root_run_id, hireId: r.hire_id, divisionId: r.division_id, workflowId: r.workflow_id,
    kind: r.kind, actor: r.actor, summary: r.summary, data: r.data, createdAt: toDate(r.created_at).toISOString(), hasSensitive: r.has_sensitive,
  };
}

export async function revealSensitive(ex: Executor, vault: Vault, orgId: string, id: string): Promise<Record<string, unknown> | null> {
  const [r] = await ex.execute<{ sealed: string | null; iv: string | null; tag: string | null; key_id: string | null }>(sql`
    select encode(sealed, 'base64') sealed, encode(iv, 'base64') iv, encode(tag, 'base64') tag, key_id from agent_trail where org_id = ${orgId} and id = ${id}::uuid`);
  if (!r?.sealed || !r.iv || !r.tag || !r.key_id) return null;
  try {
    return JSON.parse(await vault.decrypt({ ciphertext: r.sealed, iv: r.iv, tag: r.tag, keyId: r.key_id }, trailAad(orgId, id))) as Record<string, unknown>;
  } catch {
    throw new AppError(500, "trail_decrypt_failed", "Sealed content could not be decrypted (integrity check failed)");
  }
}

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------
export interface VerifyResult { ok: boolean; checked: number; firstBrokenSeq: number | null; lastSeq: number | null; headHash: string | null; reason?: string }

/** Re-compute the org's chain from its first remaining entry (anchored by the latest trail.purged checkpoint). */
export async function verifyTrail(ex: Executor, orgId: string, chunk = 1000): Promise<VerifyResult> {
  const [cp] = await ex.execute<{ data: Record<string, unknown> }>(sql`
    select data from agent_trail where org_id = ${orgId} and kind = 'trail.purged' order by agent_trail.seq desc limit 1`);
  let expectedSeq = 1;
  let expectedPrev = GENESIS_HASH;
  if (cp) {
    const through = Number(cp.data.purgedThroughSeq);
    const h = cp.data.lastPurgedHash;
    if (Number.isInteger(through) && through >= 0 && typeof h === "string") { expectedSeq = through + 1; expectedPrev = h; }
  }
  let checked = 0;
  let after = 0;
  let lastSeq: number | null = null;
  let headHash: string | null = null;
  for (;;) {
    const rows = await ex.execute<{ seq: string; run_id: string | null; root_run_id: string | null; hire_id: string | null; division_id: string | null; workflow_id: string | null; actor: string; kind: string; summary: string; data: unknown; sealed_digest: string | null; prev_hash: string; hash: string; created_at: Date }>(sql`
      select seq::text as seq, run_id, root_run_id, hire_id, division_id, workflow_id, actor, kind, summary, data, case when sealed is null then null else encode(sha256(sealed), 'hex') end as sealed_digest,
        prev_hash, hash, created_at from agent_trail where org_id = ${orgId} and seq > ${after}::int8 order by agent_trail.seq asc limit ${chunk}`);
    if (!rows.length) break;
    for (const r of rows) {
      const seq = Number(r.seq);
      const broken = (reason: string): VerifyResult => ({ ok: false, checked, firstBrokenSeq: seq, lastSeq, headHash, reason });
      if (seq !== expectedSeq) return broken(seq > expectedSeq ? "missing_entries" : "sequence_mismatch");
      if (r.prev_hash !== expectedPrev) return broken("prev_hash_mismatch");
      const h = entryHash(r.prev_hash, { orgId, actor: r.actor, rootRunId: r.root_run_id, hireId: r.hire_id, divisionId: r.division_id, workflowId: r.workflow_id, seq, runId: r.run_id, kind: r.kind, summary: r.summary, data: r.data, sealedDigest: r.sealed_digest, createdAt: toDate(r.created_at) });
      if (h !== r.hash) return broken("hash_mismatch");
      checked++;
      expectedSeq = seq + 1;
      expectedPrev = r.hash;
      lastSeq = seq;
      headHash = r.hash;
      after = seq;
    }
    if (rows.length < chunk) break;
  }
  return { ok: true, checked, firstBrokenSeq: null, lastSeq, headHash };
}

// ---------------------------------------------------------------------------
// Retention purge
// ---------------------------------------------------------------------------
export async function purgeTrailForOrg(ex: Executor, vault: Vault, orgId: string): Promise<number> {
  const [r] = await ex.execute<{ purged_through_seq: string | null; last_purged_hash: string | null; purged_count: string | null; cutoff: Date | null; retention_days: number | null }>(
    sql`select * from kz_trail_purge_prefix()`);
  if (!r?.purged_through_seq || !r.last_purged_hash) return 0;
  const through = Number(r.purged_through_seq);
  const count = Number(r.purged_count ?? 0);
  await appendTrail(ex, vault, orgId, [{
    runId: null, kind: "trail.purged", actor: "system",
    summary: `Retention purge removed ${count} trail entr${count === 1 ? "y" : "ies"} older than ${r.retention_days} days (through #${through})`,
    data: { purgedThroughSeq: through, lastPurgedHash: r.last_purged_hash, purgedCount: count, cutoff: r.cutoff ? toDate(r.cutoff).toISOString() : null, retentionDays: r.retention_days },
  }]);
  return count;
}
