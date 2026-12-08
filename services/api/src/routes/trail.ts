/**
 * Agent trail public API (§15.3). Listing is `read`; revealing sealed content, export and chain
 * verification need `audit.view`, and every reveal/export is written to audit_logs.
 */
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { can, TRAIL_KINDS, Uuid } from "@kazini/shared";
import { requireOrg } from "../lib/auth.js";
import { badRequest, forbidden, notFound, parse } from "../lib/errors.js";
import { writeAudit } from "../lib/audit.js";
import { revealSensitive, TRAIL_COLUMNS, trailOut, verifyTrail, type TrailRow } from "../lib/trail.js";

const KindList = z.string().max(600).transform((s, ctx) => {
  const kinds = s.split(",").map((x) => x.trim()).filter(Boolean);
  for (const k of kinds) if (!(TRAIL_KINDS as readonly string[]).includes(k)) { ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Unknown kind ${k}` }); return z.NEVER; }
  return kinds;
});
const flag = z.preprocess((v) => (v === undefined ? false : ["1", "true", "yes"].includes(String(v).toLowerCase())), z.boolean());

const Filters = z.object({
  runId: Uuid.optional(),
  hireId: Uuid.optional(),
  divisionId: Uuid.optional(),
  workflowId: Uuid.optional(),
  kind: KindList.optional(),
  actor: z.enum(["agent", "human", "system"]).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  q: z.string().trim().min(1).max(200).optional(),
});
type FiltersT = z.infer<typeof Filters>;

const ListQuery = Filters.extend({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(100).optional(),
  order: z.enum(["asc", "desc"]).default("desc"),
});
const Reason = z.string().trim().max(500).optional();

function decodeSeqCursor(c?: string): number | null {
  if (!c) return null;
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8")) as { s?: unknown };
    if (typeof v.s !== "number" || !Number.isSafeInteger(v.s) || v.s < 0) throw new Error();
    return v.s;
  } catch {
    throw badRequest("Invalid cursor");
  }
}
const encodeSeqCursor = (seq: number) => Buffer.from(JSON.stringify({ s: seq })).toString("base64url");

function whereOf(orgId: string, f: FiltersT): SQL {
  const conds: SQL[] = [sql`org_id = ${orgId}`];
  // A run's trail includes its descendants (division members, workflow child runs).
  if (f.runId) conds.push(sql`(run_id = ${f.runId}::uuid or root_run_id = ${f.runId}::uuid)`);
  if (f.hireId) conds.push(sql`hire_id = ${f.hireId}::uuid`);
  if (f.divisionId) conds.push(sql`division_id = ${f.divisionId}::uuid`);
  if (f.workflowId) conds.push(sql`workflow_id = ${f.workflowId}::uuid`);
  if (f.kind?.length) conds.push(sql`kind in (${sql.join(f.kind.map((k) => sql`${k}`), sql`, `)})`);
  if (f.actor) conds.push(sql`actor = ${f.actor}`);
  if (f.from) conds.push(sql`created_at >= ${f.from}::timestamptz`);
  if (f.to) conds.push(sql`created_at < ${f.to}::timestamptz`);
  if (f.q) conds.push(sql`summary ilike ${"%" + f.q.replace(/[\\%_]/g, (m) => "\\" + m) + "%"}`);
  return sql.join(conds, sql` and `);
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);
  // Neutralise spreadsheet formula injection, then quote.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};
const CSV_COLUMNS = ["seq", "id", "createdAt", "kind", "actor", "summary", "runId", "rootRunId", "hireId", "divisionId", "workflowId", "data", "hasSensitive", "sensitive", "prevHash", "hash"];

export async function trailRoutes(app: FastifyInstance) {
  const { database, vault } = app.kz;

  app.get("/v1/trail", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const q = parse(ListQuery, req.query, "query");
    const cursor = decodeSeqCursor(q.cursor);
    const asc = q.order === "asc";
    const rows = await database.withOrg(a.orgId, (tx) => tx.execute<TrailRow>(sql`
      select ${TRAIL_COLUMNS} from agent_trail
      where ${whereOf(a.orgId, q)} ${cursor === null ? sql`` : asc ? sql`and seq > ${cursor}::int8` : sql`and seq < ${cursor}::int8`}
      order by agent_trail.seq ${asc ? sql`asc` : sql`desc`} limit ${q.limit + 1}`));
    const more = rows.length > q.limit;
    const items = rows.slice(0, q.limit).map(trailOut);
    return { items, nextCursor: more && items.length ? encodeSeqCursor(items[items.length - 1]!.seq) : null };
  });

  app.get("/v1/trail/verify", { config: { permission: "audit.view" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, (tx) => verifyTrail(tx, a.orgId));
  });

  app.get("/v1/trail/export", { config: { permission: "audit.view" } }, async (req, reply) => {
    const a = requireOrg(req);
    const q = parse(Filters.extend({ format: z.enum(["jsonl", "csv"]).default("jsonl"), reveal: flag, reason: Reason }), req.query, "query");
    await database.withOrg(a.orgId, (tx) => writeAudit(tx, {
      orgId: a.orgId, actorUserId: a.userId, action: "trail.export", targetType: "trail", ip: req.ip,
      data: { format: q.format, reveal: q.reveal, reason: q.reason ?? null, filters: { ...q, format: undefined, reveal: undefined, reason: undefined }, requestId: req.id },
    }));
    const orgId = a.orgId;
    async function* lines(): AsyncGenerator<string> {
      if (q.format === "csv") yield CSV_COLUMNS.join(",") + "\n";
      let after = 0;
      for (;;) {
        const batch = await database.withOrg(orgId, async (tx) => {
          const rows = await tx.execute<TrailRow>(sql`select ${TRAIL_COLUMNS} from agent_trail where ${whereOf(orgId, q)} and seq > ${after}::int8 order by agent_trail.seq asc limit 500`);
          const out = [];
          for (const r of rows) {
            const sensitive = q.reveal && r.has_sensitive ? await revealSensitive(tx, vault, orgId, r.id) : undefined;
            out.push({ ...trailOut(r), ...(q.reveal ? { sensitive: sensitive ?? null } : {}), prevHash: r.prev_hash, hash: r.hash });
          }
          return out;
        });
        if (!batch.length) return;
        for (const e of batch) {
          if (q.format === "jsonl") yield JSON.stringify(e) + "\n";
          else yield CSV_COLUMNS.map((c) => csvCell((e as Record<string, unknown>)[c])).join(",") + "\n";
        }
        after = batch[batch.length - 1]!.seq;
        if (batch.length < 500) return;
      }
    }
    const stamp = new Date().toISOString().slice(0, 10);
    reply
      .header("content-type", q.format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8")
      .header("content-disposition", `attachment; filename="agent-trail-${stamp}.${q.format}"`)
      .header("cache-control", "no-store");
    return reply.send(Readable.from(lines()));
  });

  app.get("/v1/trail/:id", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(z.object({ id: Uuid }), req.params, "params");
    const { reveal, reason } = parse(z.object({ reveal: flag, reason: Reason }), req.query, "query");
    if (reveal && !can(a.role, "audit.view")) throw forbidden("Revealing sealed trail content requires the audit.view permission");
    return database.withOrg(a.orgId, async (tx) => {
      const [r] = await tx.execute<TrailRow>(sql`select ${TRAIL_COLUMNS} from agent_trail where org_id = ${a.orgId} and id = ${id}::uuid`);
      if (!r) throw notFound("Trail entry");
      const entry = { ...trailOut(r), prevHash: r.prev_hash, hash: r.hash };
      if (!reveal) return { entry, sensitive: null, revealed: false };
      const sensitive = r.has_sensitive ? await revealSensitive(tx, vault, a.orgId, id) : null;
      await writeAudit(tx, {
        orgId: a.orgId, actorUserId: a.userId, action: "trail.reveal", targetType: "trail_entry", targetId: id, ip: req.ip,
        data: { reason: reason ?? null, kind: r.kind, seq: Number(r.seq), runId: r.run_id, requestId: req.id },
      });
      return { entry, sensitive, revealed: true };
    });
  });
}
