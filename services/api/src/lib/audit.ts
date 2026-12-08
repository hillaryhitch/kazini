import type { Executor } from "../db/client.js";
import { auditLogs } from "../db/schema.js";

export interface AuditRow {
  orgId: string | null;
  actorUserId?: string | null;
  actorHireId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  ip?: string | null;
  data?: Record<string, unknown>;
}

/** Append an audit row. Callers pass a tx bound to the same org (RLS insert check). */
export async function writeAudit(ex: Executor, row: AuditRow): Promise<void> {
  await ex.insert(auditLogs).values({
    orgId: row.orgId,
    actorUserId: row.actorUserId ?? null,
    actorHireId: row.actorHireId ?? null,
    action: row.action.slice(0, 120),
    targetType: row.targetType ?? null,
    targetId: row.targetId ?? null,
    ip: row.ip?.slice(0, 64) ?? null,
    data: row.data ?? {},
  });
}
