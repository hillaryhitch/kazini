/**
 * Desktop Link server logic (docs/DESKTOP-LINK.md): admin policy, the three-layer authorisation of every agent operation
 * (permission switches, folder grants, prompts), the server workspace for synced copies, write-back proposals with conflict
 * handling, the offline queue, notifications and trail entries.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  DEFAULT_COMMAND_ALLOW, checkAccess, commandAllowed, findSecrets, keepBothName, lineDiff, normalizePath, sha256Hex, threeWayMerge, wrapUntrusted, type FolderGrant, type Op, type PathEnv,
} from "@kazini/link-core";
import type { Tx } from "../db/client.js";
import { deviceGrants, devicePrompts, devices, notifications, orgs, syncFiles, syncJobs, writeBackProposals, type NotifyEvent, type PromptKind } from "../db/schema.js";
import { appendTrail } from "./trail.js";
import { notifyUser } from "./notify.js";
import { limitsFor, quotaCheck, rateCheck, recordBytes } from "./bandwidth.js";
import { hubOf, type DeviceHub } from "./device-hub.js";
import { AppError } from "./errors.js";
import type { Vault } from "./vault.js";

// ---------------------------------------------------------------------------------------------------------------
export const DesktopPolicy = z.object({
  filesSyncEnabled: z.boolean().default(true),
  machineControlEnabled: z.boolean().default(true),
  screenControlEnabled: z.boolean().default(true),
  /** When non-empty, grants and operations are limited to paths inside these folders. */
  allowedFolders: z.array(z.string().max(500)).max(50).default([]),
  requireApprovalForWrites: z.boolean().default(false),
  retentionDays: z.number().int().min(1).max(365).default(30),
  maxFileMb: z.number().min(0.0005).max(100).default(10),
  maxDeviceMb: z.number().min(0.1).max(5000).default(200),
  maxFilesPerDevice: z.number().int().min(1).max(20000).default(2000),
  /** Transfer limits for sync (0 = use the server default from the environment, which may itself be unlimited). */
  deviceUploadKbps: z.number().int().min(0).max(10_000_000).default(0),
  deviceDownloadKbps: z.number().int().min(0).max(10_000_000).default(0),
  orgUploadKbps: z.number().int().min(0).max(10_000_000).default(0),
  orgDownloadKbps: z.number().int().min(0).max(10_000_000).default(0),
  deviceDailyUploadMb: z.number().min(0).max(1_000_000).default(0),
  deviceDailyDownloadMb: z.number().min(0).max(1_000_000).default(0),
  orgDailyUploadMb: z.number().min(0).max(1_000_000).default(0),
  orgDailyDownloadMb: z.number().min(0).max(1_000_000).default(0),
  commandAllow: z.array(z.string().max(100)).max(100).default(DEFAULT_COMMAND_ALLOW),
});
export type DesktopPolicy = z.infer<typeof DesktopPolicy>;
export function desktopPolicy(settings: Record<string, unknown> | null | undefined): DesktopPolicy {
  const p = DesktopPolicy.safeParse((settings ?? {}).desktop ?? {});
  return p.success ? p.data : DesktopPolicy.parse({});
}
export async function loadPolicy(tx: Tx, orgId: string): Promise<DesktopPolicy> {
  const [o] = await tx.select({ settings: orgs.settings }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  return desktopPolicy(o?.settings);
}

type Dev = typeof devices.$inferSelect;
const DAY = 86_400_000;
const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function permsActive(d: Dev, now = new Date()): boolean {
  return d.status === "active" && !d.killed && (!d.permsExpiresAt || d.permsExpiresAt.getTime() > now.getTime());
}
export const envOf = (hub: DeviceHub, d: Dev): PathEnv => {
  const i = hub.info(d.id);
  const os = (i?.os ?? d.os).toLowerCase();
  return { home: i?.home || "/home/user", caseInsensitive: os.includes("win") || os.includes("darwin") || os.includes("mac") };
};

export async function activeGrants(tx: Tx, orgId: string, deviceId: string, now = new Date()): Promise<FolderGrant[]> {
  const rows = await tx.select().from(deviceGrants).where(and(eq(deviceGrants.orgId, orgId), eq(deviceGrants.deviceId, deviceId), isNull(deviceGrants.revokedAt)));
  return rows.filter((g) => !g.expiresAt || g.expiresAt > now).map((g) => ({ path: g.path, read: g.canRead, write: g.canWrite, delete: g.canDelete, expiresAt: iso(g.expiresAt) }));
}

/** The state mirrored to the companion (permissions + grants), sent as a signed grants.set command. */
export async function deviceState(tx: Tx, d: Dev, policy: DesktopPolicy) {
  const grants = (await activeGrants(tx, d.orgId, d.id)).filter((g) => !policy.allowedFolders.length || policy.allowedFolders.some((f) => g.path === f || g.path.startsWith(f.replace(/\/$/, "") + "/")));
  const active = permsActive(d);
  return {
    grants, killed: d.killed || d.status !== "active",
    perms: { filesSync: active && d.filesSync && policy.filesSyncEnabled, machineControl: active && d.machineControl && policy.machineControlEnabled, screenControl: active && d.screenControl && d.machineControl && policy.screenControlEnabled },
    commandAllow: policy.commandAllow,
  };
}
export async function pushState(app: FastifyInstance, tx: Tx, d: Dev): Promise<void> {
  const hub = hubOf(app);
  if (!hub.online(d.id)) return;
  const policy = await loadPolicy(tx, d.orgId);
  const state = await deviceState(tx, d, policy);
  try { const r = await hub.send({ deviceId: d.id, grantVersion: d.grantVersion, op: "grants.set", args: state, timeoutMs: 10_000 }); if (!r.ok) app.log.warn({ code: r.error?.code }, "device refused the state push"); } catch { /* offline: the device mirrors it on reconnect */ }
}

// ---------------------------------------------------------------------------------------------------------------
// Notifications and trail
const EVENT_OF: Record<string, NotifyEvent> = { prompt: "prompt", proposal: "proposal", decision: "proposal", writeback: "reconnect", device: "device" };
export async function notifyOwner(app: FastifyInstance, tx: Tx, d: Dev, n: { kind: string; title: string; body?: string; link?: string }) {
  await notifyUser(app, tx, { orgId: d.orgId, userId: d.ownerId, event: EVENT_OF[n.kind] ?? "device", title: n.title, body: n.body ?? "", link: n.link ?? null });
  hubOf(app).push(d.id, { type: "notify", title: n.title, body: n.body ?? "" });
}
async function trail(app: FastifyInstance, tx: Tx, d: { orgId: string }, e: { runId?: string | null; kind: "decision" | "approval.requested" | "approval.decided" | "policy.denied" | "tool.call" | "tool.result"; actor: "agent" | "human" | "system"; summary: string; data?: Record<string, unknown>; sensitive?: Record<string, unknown> }) {
  await appendTrail(tx, app.kz.vault, d.orgId, [{ runId: e.runId ?? null, kind: e.kind, actor: e.actor, summary: e.summary.slice(0, 480), data: { desktop: true, ...e.data }, sensitive: e.sensitive }]);
}
export const recordTrail = trail;

/** Uploads are only accepted for a sync.push the server itself asked for (path + device, 5 minutes). */
const expected = new Map<string, number>();
export const expectUpload = (deviceId: string, path: string) => { expected.set(`${deviceId}|${path}`, Date.now() + 300_000); };
export const uploadExpected = (deviceId: string, path: string) => { const e = expected.get(`${deviceId}|${path}`); return !!e && e > Date.now(); };
export const uploadDone = (deviceId: string, path: string) => { expected.delete(`${deviceId}|${path}`); };

// ---------------------------------------------------------------------------------------------------------------
// Prompts
export interface NeededPrompt { kind: PromptKind; key: string; detail: Record<string, unknown> }

async function findApproval(tx: Tx, d: Dev, n: NeededPrompt, runId: string | null): Promise<string | null> {
  const rows = await tx.select().from(devicePrompts).where(and(eq(devicePrompts.orgId, d.orgId), eq(devicePrompts.deviceId, d.id), eq(devicePrompts.kind, n.kind), eq(devicePrompts.status, "approved"),
    sql`${devicePrompts.detail}->>'key' = ${n.key}`)).orderBy(desc(devicePrompts.createdAt)).limit(20);
  for (const p of rows) {
    if (p.scope === "always") return p.id;
    if (p.scope === "task" && runId && p.runId === runId) return p.id;
    if (p.scope === "once" && !(p.detail as { used?: boolean }).used) return p.id;
  }
  return null;
}
async function consume(tx: Tx, id: string) {
  await tx.update(devicePrompts).set({ detail: sql`${devicePrompts.detail} || '{"used": true}'::jsonb` }).where(and(eq(devicePrompts.id, id), eq(devicePrompts.scope, "once")));
}

export async function createPrompt(app: FastifyInstance, tx: Tx, d: Dev, n: NeededPrompt, ctx: { runId: string | null; hireId: string | null }, after: Array<() => void> = []) {
  const [dup] = await tx.select().from(devicePrompts).where(and(eq(devicePrompts.orgId, d.orgId), eq(devicePrompts.deviceId, d.id), eq(devicePrompts.kind, n.kind), eq(devicePrompts.status, "pending"),
    sql`${devicePrompts.detail}->>'key' = ${n.key}`, gt(devicePrompts.expiresAt, new Date()))).limit(1);
  if (dup) return dup;
  const [p] = await tx.insert(devicePrompts).values({ orgId: d.orgId, deviceId: d.id, runId: ctx.runId, hireId: ctx.hireId, kind: n.kind, detail: { ...n.detail, key: n.key }, expiresAt: new Date(Date.now() + app.kz.config.DEVICE_PROMPT_TTL_MINUTES * 60_000) }).returning();
  await notifyOwner(app, tx, d, { kind: "prompt", title: `Permission needed: ${promptTitle(n.kind)}`, body: promptLine(n), link: "/devices" });
  // The device answers within milliseconds, so the frame goes out only after this transaction has committed.
  after.push(() => hubOf(app).push(d.id, { type: "prompt", promptId: p!.id, kind: n.kind, detail: n.detail, expiresAt: p!.expiresAt.getTime() }));
  await trail(app, tx, d, { runId: ctx.runId, kind: "approval.requested", actor: "agent", summary: `Asked permission on ${d.name || "a device"}: ${promptTitle(n.kind)}`, data: { promptId: p!.id, promptKind: n.kind, deviceId: d.id, key: n.key } });
  return p!;
}
export const promptTitle = (k: PromptKind) => ({ folder_access: "open a folder", delete: "delete a file", overwrite: "replace a file", command: "run a command", screen: "look at the screen", keyboard: "use keyboard and mouse", egress: "copy files off this computer" })[k];
export const promptLine = (n: NeededPrompt) => String(n.detail.summary ?? n.key);

export async function decidePrompt(app: FastifyInstance, tx: Tx, orgId: string, promptId: string, by: { userId: string | null; via: "web" | "device" }, decision: "approved" | "rejected", scope: "once" | "task" | "always" = "once") {
  const [p] = await tx.select().from(devicePrompts).where(and(eq(devicePrompts.orgId, orgId), eq(devicePrompts.id, promptId))).limit(1);
  if (!p) throw new AppError(404, "not_found", "Prompt not found");
  if (p.status !== "pending") return p;
  if (p.expiresAt.getTime() <= Date.now()) { await tx.update(devicePrompts).set({ status: "expired" }).where(eq(devicePrompts.id, p.id)); return { ...p, status: "expired" as const }; }
  const [u] = await tx.update(devicePrompts).set({ status: decision, scope: decision === "approved" ? scope : null, decidedBy: by.userId, decidedVia: by.via, decidedAt: new Date() }).where(and(eq(devicePrompts.id, p.id), eq(devicePrompts.status, "pending"))).returning();
  const [d] = await tx.select().from(devices).where(eq(devices.id, p.deviceId)).limit(1);
  if (d) {
    hubOf(app).push(d.id, { type: "prompt.cancel", promptId: p.id, decision });
    await trail(app, tx, d, { runId: p.runId, kind: "approval.decided", actor: "human", summary: `${decision === "approved" ? "Approved" : "Rejected"} (${scope}, via ${by.via}): ${promptTitle(p.kind)} on ${d.name || "a device"}`, data: { promptId: p.id, promptKind: p.kind, decision, scope, via: by.via, deviceId: d.id } });
  }
  return u ?? p;
}

// ---------------------------------------------------------------------------------------------------------------
// Server workspace (synced copies)
const b64 = (b: Buffer) => b.toString("base64");
const syncAad = (orgId: string, id: string) => `kazini:sync:${orgId}:${id}`;
export const isText = (b: Buffer) => { if (b.includes(0)) return false; try { new TextDecoder("utf-8", { fatal: true }).decode(b); return true; } catch { return false; } };

export class SyncRejected extends AppError { constructor(code: string, msg: string) { super(422, code, msg); } }

export async function storeSyncFile(app: FastifyInstance, tx: Tx, d: Dev, policy: DesktopPolicy, p: { path: string; data: Buffer; hireId?: string | null }) {
  const size = p.data.length;
  if (size > policy.maxFileMb * 1_048_576) throw new SyncRejected("file_too_large", `File is ${(size / 1_048_576).toFixed(1)} MB; the limit is ${policy.maxFileMb} MB`);
  if (isText(p.data)) {
    const secrets = findSecrets(p.data.toString("utf8"));
    if (secrets.length) throw new SyncRejected("secrets_found", `Not copied: the file looks like it contains secrets (${secrets.join(", ")})`);
  }
  const [agg] = await tx.select({ n: sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(size),0)::float8` }).from(syncFiles).where(and(eq(syncFiles.orgId, d.orgId), eq(syncFiles.deviceId, d.id)));
  const [existing] = await tx.select().from(syncFiles).where(and(eq(syncFiles.deviceId, d.id), eq(syncFiles.path, p.path))).limit(1);
  if (!existing && (agg?.n ?? 0) >= policy.maxFilesPerDevice) throw new SyncRejected("too_many_files", `The server workspace for this device is full (${policy.maxFilesPerDevice} files)`);
  const total = (agg?.bytes ?? 0) - (existing?.size ?? 0) + size;
  if (total > policy.maxDeviceMb * 1_048_576) throw new SyncRejected("quota_exceeded", `This would exceed the device quota of ${policy.maxDeviceMb} MB`);
  const id = existing?.id ?? randomUUID();
  const sealed = await app.kz.vault.encrypt(b64(p.data), syncAad(d.orgId, id), d.orgId);
  const sha = sha256Hex(p.data);
  const expiresAt = new Date(Date.now() + policy.retentionDays * DAY);
  if (existing) await tx.update(syncFiles).set({ size, sha256: sha, version: existing.version + 1, sealed, workingSha256: null, expiresAt, hireId: p.hireId ?? existing.hireId }).where(eq(syncFiles.id, id));
  else await tx.insert(syncFiles).values({ id, orgId: d.orgId, deviceId: d.id, hireId: p.hireId ?? null, path: p.path, size, sha256: sha, sealed, expiresAt });
  await tx.insert(syncJobs).values({ orgId: d.orgId, deviceId: d.id, kind: "upload", status: "done", path: p.path, bytes: size });
  return { id, sha256: sha, size, version: (existing?.version ?? 0) + 1 };
}

export async function readSync(app: FastifyInstance, tx: Tx, orgId: string, row: typeof syncFiles.$inferSelect): Promise<Buffer> {
  return Buffer.from(await app.kz.vault.decrypt(row.sealed, syncAad(orgId, row.id)), "base64");
}

/** What the agent sees for a synced path: the latest pending or approved proposal if any, else the synced original. */
async function workingCopy(app: FastifyInstance, tx: Tx, d: Dev, path: string) {
  const [prop] = await tx.select().from(writeBackProposals).where(and(eq(writeBackProposals.deviceId, d.id), eq(writeBackProposals.path, path), or(eq(writeBackProposals.status, "pending"), eq(writeBackProposals.status, "approved")))).orderBy(desc(writeBackProposals.createdAt)).limit(1);
  if (prop) return { data: Buffer.from(await app.kz.vault.decrypt(prop.sealed, syncAad(d.orgId, prop.id)), "base64"), proposed: true };
  const [row] = await tx.select().from(syncFiles).where(and(eq(syncFiles.deviceId, d.id), eq(syncFiles.path, path))).limit(1);
  if (!row) return null;
  return { data: await readSync(app, tx, d.orgId, row), proposed: false };
}

export async function createProposal(app: FastifyInstance, tx: Tx, d: Dev, policy: DesktopPolicy, p: { path: string; data: Buffer; runId: string | null; hireId: string | null }) {
  if (p.data.length > policy.maxFileMb * 1_048_576) throw new SyncRejected("file_too_large", `Proposed file is over the ${policy.maxFileMb} MB limit`);
  const [base] = await tx.select().from(syncFiles).where(and(eq(syncFiles.deviceId, d.id), eq(syncFiles.path, p.path))).limit(1);
  const baseData = base ? await readSync(app, tx, d.orgId, base) : null;
  const newSha = sha256Hex(p.data);
  let diff = "";
  if (isText(p.data) && (!baseData || isText(baseData)) && p.data.length < 200_000 && (!baseData || baseData.length < 200_000)) diff = baseData ? lineDiff(baseData.toString("utf8"), p.data.toString("utf8")) : p.data.toString("utf8").split("\n").map((l) => "+ " + l).join("\n");
  else diff = `(${isText(p.data) ? "large text" : "binary"} file, ${p.data.length} bytes)`;
  // A newer proposal for the same path replaces an older pending one.
  await tx.update(writeBackProposals).set({ status: "expired", result: { superseded: true } }).where(and(eq(writeBackProposals.deviceId, d.id), eq(writeBackProposals.path, p.path), eq(writeBackProposals.status, "pending")));
  const id = randomUUID();
  const sealed = await app.kz.vault.encrypt(b64(p.data), syncAad(d.orgId, id), d.orgId);
  await tx.insert(writeBackProposals).values({ id, orgId: d.orgId, deviceId: d.id, hireId: p.hireId, runId: p.runId, path: p.path, kind: base ? "change" : "new", baseSha256: base?.sha256 ?? null, newSha256: newSha, sealed, diff, expiresAt: new Date(Date.now() + policy.retentionDays * DAY) });
  await notifyOwner(app, tx, d, { kind: "proposal", title: "A proposed change needs your approval", body: `${p.path.split("/").pop()} (${base ? "change" : "new file"})`, link: "/devices" });
  await trail(app, tx, d, { runId: p.runId, kind: "decision", actor: "agent", summary: `Proposed a ${base ? "change to" : "new file"} ${p.path} for approval`, data: { proposalId: id, path: p.path, newSha256: newSha, baseSha256: base?.sha256 ?? null }, sensitive: { diff: diff.slice(0, 20_000) } });
  return { proposalId: id, status: "pending" as const, kind: base ? "change" as const : "new" as const };
}

// ---------------------------------------------------------------------------------------------------------------
// Write-back to the machine with conflict handling
type Prop = typeof writeBackProposals.$inferSelect;
async function setProposal(tx: Tx, id: string, status: Prop["status"], result: Record<string, unknown>) {
  await tx.update(writeBackProposals).set({ status, result, appliedAt: status === "applied" || status === "kept_both" ? new Date() : null }).where(eq(writeBackProposals.id, id));
}

export async function applyProposal(app: FastifyInstance, orgId: string, proposalId: string): Promise<Prop["status"]> {
  const { database } = app.kz;
  const hub = hubOf(app);
  const ctx = await database.withOrg(orgId, async (tx) => {
    const [p] = await tx.select().from(writeBackProposals).where(and(eq(writeBackProposals.orgId, orgId), eq(writeBackProposals.id, proposalId))).limit(1);
    if (!p || p.status !== "approved") return null;
    const [d] = await tx.select().from(devices).where(eq(devices.id, p.deviceId)).limit(1);
    if (!d) return null;
    const policy = await loadPolicy(tx, orgId);
    const grants = await activeGrants(tx, orgId, d.id);
    const content = Buffer.from(await app.kz.vault.decrypt(p.sealed, syncAad(orgId, p.id)), "base64");
    const [base] = p.baseSha256 ? await tx.select().from(syncFiles).where(and(eq(syncFiles.deviceId, d.id), eq(syncFiles.path, p.path))).limit(1) : [];
    const baseData = base && base.sha256 === p.baseSha256 ? await readSync(app, tx, orgId, base) : null;
    return { p, d, policy, grants, content, baseData };
  });
  if (!ctx) return "failed";
  const { p, d, policy, grants, content, baseData } = ctx;
  if (!hub.online(d.id)) return "approved"; // stays queued until the device reconnects
  // Download limits: a throttled change stays approved and queued; the next drain (every 30 s, or on reconnect) retries it.
  const lim = limitsFor(policy, app.kz.config, "down");
  const gate = await database.withOrg(orgId, async (tx) => {
    const q = await quotaCheck(tx, orgId, d.id, "down", content.length, lim);
    if (!q.ok) return q;
    const r = rateCheck(orgId, d.id, "down", content.length, lim);
    if (r.ok) await recordBytes(tx, orgId, d.id, "down", content.length);
    return r;
  });
  if (!gate.ok) {
    await database.withOrg(orgId, (tx) => tx.update(writeBackProposals).set({ result: { deferred: gate.code, reason: gate.message, retryAfterSec: gate.retryAfterSec } }).where(eq(writeBackProposals.id, p.id)));
    return "approved";
  }
  const fail = async (status: Prop["status"], result: Record<string, unknown>, title: string) => {
    await database.withOrg(orgId, async (tx) => {
      await setProposal(tx, p.id, status, result);
      await notifyOwner(app, tx, d, { kind: "writeback", title, body: p.path, link: "/devices" });
      await trail(app, tx, d, { runId: p.runId, kind: "decision", actor: "system", summary: `${title}: ${p.path}`, data: { proposalId: p.id, status, ...result } });
    });
    return status;
  };
  if (!permsActive(d) || !policy.filesSyncEnabled && !policy.machineControlEnabled) return fail("failed", { reason: "permissions are off or the device is revoked" }, "A change was not applied");
  if (!d.filesSync && !d.machineControl) return fail("failed", { reason: "neither permission is on" }, "A change was not applied");
  const env = envOf(hub, d);
  const access = checkAccess(grants, p.path, "write", env);
  if (!access.ok) return fail("failed", { reason: access.detail }, "A change was not applied");
  if (policy.allowedFolders.length && !policy.allowedFolders.some((f) => access.path === f || access.path.startsWith(f.replace(/\/$/, "") + "/"))) return fail("failed", { reason: "outside the folders your organisation allows" }, "A change was not applied");

  const send = (op: Op, args: Record<string, unknown>) => hub.send({ deviceId: d.id, grantVersion: d.grantVersion, op, args, runId: p.runId, hireId: p.hireId, timeoutMs: 60_000 });
  try {
    const cur = await send("fs.read", { path: p.path, maxBytes: Math.ceil(policy.maxFileMb * 1_048_576) });
    const exists = cur.ok;
    if (!exists && (cur.error?.code !== "not_found")) return fail("failed", { reason: cur.error?.message ?? "could not read the local file" }, "A change was not applied");
    const local = exists ? Buffer.from((cur.data as { contentBase64: string }).contentBase64, "base64") : null;
    const localSha = local ? sha256Hex(local) : "";
    const write = (path: string, data: Buffer, ifSha: string, overwrite: boolean) => send("fs.write", { path, contentBase64: b64(data), ifSha, overwrite, writeBack: true, mkdirp: true });
    const keepBoth = async (why: string) => {
      const alt = keepBothName(p.path);
      const r = await write(alt, content, "", false);
      if (!r.ok) return fail("failed", { reason: r.error?.message ?? "could not write the second copy" }, "A change was not applied");
      return fail("kept_both", { reason: why, copy: alt }, "Both copies were kept");
    };
    if (!local) {
      const r = await write(p.path, content, "", false);
      if (!r.ok) return fail(r.error?.code === "changed" ? "conflict" : "failed", { reason: r.error?.message ?? "write failed" }, "A change was not applied");
    } else if (p.kind === "new" || !p.baseSha256) {
      if (localSha === p.newSha256) { /* already identical */ } else return keepBoth("a file with that name already exists on the machine");
    } else if (localSha === p.baseSha256) {
      const r = await write(p.path, content, localSha, true);
      if (!r.ok) return r.error?.code === "changed" ? keepBoth("the file changed while it was being applied") : fail("failed", { reason: r.error?.message ?? "write failed" }, "A change was not applied");
    } else if (localSha === p.newSha256) {
      /* nothing to do */
    } else {
      // The file changed locally since it was synced: merge only when it is text and the merge is clean.
      if (baseData && isText(baseData) && isText(local) && isText(content)) {
        const m = threeWayMerge(baseData.toString("utf8"), local.toString("utf8"), content.toString("utf8"));
        if (m.clean) {
          const r = await write(p.path, Buffer.from(m.merged), localSha, true);
          if (r.ok) { await database.withOrg(orgId, async (tx) => { await setProposal(tx, p.id, "applied", { merged: true }); await notifyOwner(app, tx, d, { kind: "writeback", title: "A change was merged with your edits", body: p.path, link: "/devices" }); await trail(app, tx, d, { runId: p.runId, kind: "decision", actor: "system", summary: `Merged an agent change with local edits: ${p.path}`, data: { proposalId: p.id, merged: true } }); }); await rebase(app, orgId, d, p.path, Buffer.from(m.merged)); return "applied"; }
          if (r.error?.code !== "changed") return fail("failed", { reason: r.error?.message ?? "write failed" }, "A change was not applied");
        }
      }
      return keepBoth("the file was changed on your machine and the changes could not be merged cleanly");
    }
    await database.withOrg(orgId, async (tx) => {
      await setProposal(tx, p.id, "applied", {});
      await notifyOwner(app, tx, d, { kind: "writeback", title: "A change was applied to your computer", body: p.path, link: "/devices" });
      await trail(app, tx, d, { runId: p.runId, kind: "decision", actor: "system", summary: `Applied an approved change: ${p.path}`, data: { proposalId: p.id, newSha256: p.newSha256 } });
    });
    await rebase(app, orgId, d, p.path, content);
    return "applied";
  } catch (e) {
    if (e instanceof AppError && (e.code === "device_offline" || e.code === "device_timeout")) return "approved";
    throw e;
  }
}
/** After a successful write-back the synced original becomes the new content. */
async function rebase(app: FastifyInstance, orgId: string, d: Dev, path: string, content: Buffer) {
  await app.kz.database.withOrg(orgId, async (tx) => {
    const [row] = await tx.select().from(syncFiles).where(and(eq(syncFiles.deviceId, d.id), eq(syncFiles.path, path))).limit(1);
    if (!row) return;
    const sealed = await app.kz.vault.encrypt(b64(content), syncAad(orgId, row.id), orgId);
    await tx.update(syncFiles).set({ sealed, sha256: sha256Hex(content), size: content.length, version: row.version + 1 }).where(eq(syncFiles.id, row.id));
  });
}

/** The offline queue worker for one device: apply everything approved while it was away. */
export async function drainQueue(app: FastifyInstance, orgId: string, deviceId: string): Promise<number> {
  const ids = await app.kz.database.withOrg(orgId, (tx) => tx.select({ id: writeBackProposals.id }).from(writeBackProposals)
    .where(and(eq(writeBackProposals.orgId, orgId), eq(writeBackProposals.deviceId, deviceId), eq(writeBackProposals.status, "approved"))).orderBy(asc(writeBackProposals.createdAt)).limit(50));
  let done = 0;
  for (const { id } of ids) { const s = await applyProposal(app, orgId, id); if (s !== "approved") done++; }
  return done;
}

/** Sent when a device reconnects: what happened while it was away. */
export async function reconnectSummary(app: FastifyInstance, orgId: string, deviceId: string) {
  const { database } = app.kz;
  return database.withOrg(orgId, async (tx) => {
    const [d] = await tx.select().from(devices).where(eq(devices.id, deviceId)).limit(1);
    if (!d) return;
    const [c] = await tx.select({
      prompts: sql<number>`(select count(*)::int from device_prompts where device_id = ${deviceId} and status = 'pending' and expires_at > now())`,
      proposals: sql<number>`(select count(*)::int from write_back_proposals where device_id = ${deviceId} and status = 'pending')`,
      queued: sql<number>`(select count(*)::int from write_back_proposals where device_id = ${deviceId} and status = 'approved')`,
    }).from(devices).where(eq(devices.id, deviceId));
    const parts = [c?.queued ? `${c.queued} approved change${c.queued === 1 ? "" : "s"} will be applied now` : "", c?.proposals ? `${c.proposals} change${c.proposals === 1 ? "" : "s"} waiting for your approval` : "", c?.prompts ? `${c.prompts} permission request${c.prompts === 1 ? "" : "s"} waiting` : ""].filter(Boolean);
    if (parts.length) hubOf(app).push(d.id, { type: "notify", title: "Kazini has work for you", body: parts.join("; ") });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Agent operations (runtime tools)
export const DESKTOP_TOOLS = ["status", "list_files", "read_file", "write_file", "move_file", "delete_file", "search", "run_command", "sync_file", "browser_tabs", "browser_read", "browser_fill", "browser_download", "screen_capture", "screen_input"] as const;
export type DesktopTool = (typeof DESKTOP_TOOLS)[number];
const OP_OF: Record<Exclude<DesktopTool, "status">, Op> = {
  list_files: "fs.list", read_file: "fs.read", write_file: "fs.write", move_file: "fs.move", delete_file: "fs.delete", search: "fs.search", run_command: "cmd.run", sync_file: "sync.push", browser_tabs: "browser.tabs",
  browser_read: "browser.read", browser_fill: "browser.fill", browser_download: "browser.download", screen_capture: "screen.capture", screen_input: "screen.input",
};
export interface ExecParams { orgId: string; hireId: string; runId: string | null; tool: DesktopTool; args: Record<string, unknown>; deviceId?: string }
type R = Record<string, unknown>;
const deny = (code: string, message: string, extra: R = {}): R => ({ ok: false, error: { code, message }, ...extra });

const inside = (p: string, folders: string[], env: PathEnv) => !folders.length || folders.some((f) => { const n = normalizePath(f, env); return !!n && (p === n || p.startsWith(n.replace(/\/$/, "") + "/")); });

export async function agentExec(app: FastifyInstance, p: ExecParams): Promise<R> {
  const { database } = app.kz;
  const hub = hubOf(app);
  const after: Array<() => void> = [];
  const plan = await database.withOrg(p.orgId, async (tx) => {
    const policy = await loadPolicy(tx, p.orgId);
    const rows = await tx.select().from(devices).where(and(eq(devices.orgId, p.orgId), eq(devices.status, "active"), p.deviceId ? eq(devices.id, p.deviceId) : eq(devices.hireId, p.hireId))).orderBy(desc(devices.lastSeenAt));
    const d = rows.find((x) => hub.online(x.id)) ?? rows[0];
    if (!d) return { kind: "result" as const, r: deny("no_device", "No computer is paired with this agent. Ask the person to open the pairing link from the Devices page.") };
    if (p.tool === "status") {
      const grants = await activeGrants(tx, p.orgId, d.id);
      const st = await deviceState(tx, d, policy);
      return { kind: "result" as const, r: { ok: true, device: { id: d.id, name: d.name, os: d.os, online: hub.online(d.id), tier: d.tier }, permissions: st.perms, killed: st.killed, folders: grants.map((g) => ({ path: g.path, read: g.read, write: g.write, delete: g.delete, expiresAt: g.expiresAt })), commandAllowlist: policy.commandAllow, hint: "Folders and permissions are chosen by the person on the Devices page." } };
    }
    const tool = p.tool;
    const now = new Date();
    const state = await deviceState(tx, d, policy);
    const online = hub.online(d.id);
    const env = envOf(hub, d);
    const op = OP_OF[tool];
    const isBrowser = tool.startsWith("browser_"), isScreen = tool.startsWith("screen_"), isSync = tool === "sync_file";
    const deviceMode = state.perms.machineControl && online;
    const serverCopyOk = state.perms.filesSync && ["list_files", "read_file", "search", "write_file"].includes(tool);

    if (d.killed) return { kind: "result" as const, r: deny("killed", "The kill switch is on for this computer. Nothing will run until the person turns it off.") };
    if (isSync && !state.perms.filesSync) return { kind: "result" as const, r: deny("permission_off", 'The "Download and work on our server" permission is off for this computer.') };
    if ((isBrowser || isScreen || tool === "run_command") && !state.perms.machineControl) return { kind: "result" as const, r: deny("permission_off", 'The "Work on my machine remotely" permission is off for this computer.') };
    if (isScreen && !state.perms.screenControl) return { kind: "result" as const, r: deny("permission_off", "Screen and keyboard control is off for this computer.") };
    if (!deviceMode && !serverCopyOk && !isSync) {
      if (!state.perms.machineControl) return { kind: "result" as const, r: deny("permission_off", 'Both permissions are off, or only "Download and work on our server" is on and this action needs the machine itself.') };
      return { kind: "result" as const, r: deny("device_offline", "The computer is offline. Work on synced copies instead (sync_file when it is online), or try again later.") };
    }
    if ((isSync || isBrowser || isScreen) && !online) return { kind: "result" as const, r: deny("device_offline", "The computer is offline.") };

    // --- paths and rights
    const needs: Array<NeededPrompt> = [];
    let grant: FolderGrant | null = null;
    if (!isBrowser && !isScreen) {
      const targets: Array<{ key: string; right: "read" | "write" | "delete" }> = tool === "move_file" ? [{ key: "from", right: "write" }, { key: "to", right: "write" }]
        : tool === "delete_file" ? [{ key: "path", right: "delete" }] : tool === "write_file" ? [{ key: "path", right: "write" }] : tool === "run_command" ? [{ key: "cwd", right: "read" }] : [{ key: "path", right: "read" }];
      if (deviceMode || isSync) {
        const seenFolders = new Set<string>();
        for (const t of targets) {
          const raw = String(p.args[t.key] ?? "");
          if (!raw) return { kind: "result" as const, r: deny("invalid_input", `${t.key} is required: an absolute path inside a granted folder`) };
          const dec = checkAccess(state.grants, raw, t.right, env, now);
          if (!dec.ok) return { kind: "result" as const, r: deny(dec.reason === "deny-list" ? "deny_list" : "not_granted", `${dec.detail}. The person controls folder access on the Devices page.`, { reason: dec.reason }) };
          if (!inside(dec.path, policy.allowedFolders, env)) return { kind: "result" as const, r: deny("policy", "Your organisation does not allow that folder.") };
          p.args = { ...p.args, [t.key]: dec.path };
          if (!seenFolders.has(dec.grant.path)) { seenFolders.add(dec.grant.path); needs.push({ kind: "folder_access", key: dec.grant.path, detail: { summary: `${tool.replace("_", " ")} in ${dec.grant.path}`, folder: dec.grant.path, path: dec.path } }); }
          grant = dec.grant;
          if (tool === "delete_file") needs.push({ kind: "delete", key: dec.path, detail: { summary: `Delete ${dec.path}`, path: dec.path } });
          if ((tool === "write_file" || tool === "move_file") && t.key !== "from" && (p.args.overwrite === true || policy.requireApprovalForWrites)) needs.push({ kind: "overwrite", key: dec.path, detail: { summary: `Replace or write ${dec.path}`, path: dec.path } });
          if (isSync) needs.push({ kind: "egress", key: `sync:${dec.grant.path}`, detail: { summary: `Copy ${dec.path} to the Kazini server`, path: dec.path, folder: dec.grant.path } });
          if (tool === "run_command") {
            const cmd = String(p.args.command ?? "");
            if (!cmd || cmd.length > 2000) return { kind: "result" as const, r: deny("invalid_input", "command is required (max 2000 characters)") };
            if (!commandAllowed(cmd, policy.commandAllow)) needs.push({ kind: "command", key: cmd, detail: { summary: `Run: ${cmd.slice(0, 200)}`, command: cmd, cwd: dec.path } });
          }
        }
      } else if (tool !== "write_file" && tool !== "list_files" && tool !== "read_file" && tool !== "search") {
        return { kind: "result" as const, r: deny("device_offline", "The computer is offline.") };
      }
    }
    if (tool === "write_file" && deviceMode && (typeof p.args.content !== "string")) return { kind: "result" as const, r: deny("invalid_input", "content (string) is required") };
    if (tool === "write_file" && grant && !grant.write) return { kind: "result" as const, r: deny("not_granted", "That folder is read-only.") };
    if (isScreen) needs.push({ kind: tool === "screen_input" ? "keyboard" : "screen", key: tool === "screen_input" ? "keyboard" : "screen", detail: { summary: tool === "screen_input" ? "Use the keyboard and mouse" : "Look at the screen" } });
    if (tool === "browser_fill" || tool === "browser_download") needs.push({ kind: "egress", key: `browser:${tool}`, detail: { summary: tool === "browser_fill" ? "Fill in a form in your browser" : `Download ${String(p.args.url ?? "").slice(0, 150)} in your browser` } });

    if (!deviceMode && !isSync) return { kind: "server" as const, d, policy, tool, now };

    // --- prompts: every needed one must have a valid approval; once-approvals are consumed
    const used: string[] = [];
    const missing: Array<{ n: NeededPrompt; id: string }> = [];
    for (const n of needs) {
      const ap = await findApproval(tx, d, n, p.runId);
      if (!ap) missing.push({ n, id: (await createPrompt(app, tx, d, n, { runId: p.runId, hireId: p.hireId }, after)).id });
      else used.push(ap);
    }
    if (missing.length) {
      const m = missing[0]!;
      return { kind: "result" as const, r: { ok: false, status: "needs_approval", promptId: m.id, promptKind: m.n.kind, promptIds: missing.map((x) => x.id), error: { code: "needs_approval", message: `Waiting for the person to approve: ${missing.map((x) => `${promptTitle(x.n.kind)} (${promptLine(x.n)})`).join("; ")}. They were notified on their computer and in Kazini. Do not retry in a loop: tell them what you need, then continue with other work or finish.` } } };
    }
    for (const id of used) await consume(tx, id);
    return { kind: "device" as const, d, op, grantVersion: d.grantVersion, promptIds: used, policy };
  });

  for (const f of after) f();
  if (plan.kind === "result") return plan.r;
  if (plan.kind === "server") return serverOp(app, p, plan.d, plan.policy);

  // --- device round trip
  const { d, op } = plan;
  let args: R = { ...p.args };
  if (op === "fs.delete") args = { path: p.args.path };
  if (op === "fs.write") args = { path: p.args.path, contentBase64: Buffer.from(String(p.args.content ?? ""), "utf8").toString("base64"), overwrite: p.args.overwrite === true, mkdirp: p.args.mkdirp !== false, ifSha: typeof p.args.ifSha === "string" ? p.args.ifSha : undefined };
  if (op === "fs.move") args = { from: p.args.from, to: p.args.to, overwrite: p.args.overwrite === true };
  if (op === "sync.push") expectUpload(d.id, String(p.args.path));
  if (op === "sync.push") args = { path: p.args.path, maxBytes: Math.ceil(plan.policy.maxFileMb * 1_048_576) };
  if (plan.promptIds.length) args.promptId = plan.promptIds[plan.promptIds.length - 1];
  let res;
  try { res = await hub.send({ deviceId: d.id, grantVersion: plan.grantVersion, op, args, runId: p.runId, hireId: p.hireId, timeoutMs: op === "sync.push" ? 120_000 : 30_000 }); }
  catch (e) { if (e instanceof AppError) return deny(e.code, e.message); throw e; }
  if (!res.ok) return deny(res.error?.code ?? "device_error", res.error?.message ?? "The device refused");
  return finishDevice(app, p, d, op, res.data as R, plan.policy);
}

async function finishDevice(app: FastifyInstance, p: ExecParams, d: Dev, op: Op, data: R, policy: DesktopPolicy): Promise<R> {
  if (op === "fs.read") {
    const buf = Buffer.from(String(data.contentBase64 ?? ""), "base64");
    if (!isText(buf)) return { ok: true, source: "device", path: p.args.path, size: buf.length, sha256: sha256Hex(buf), binary: true, note: "Binary file; content not shown." };
    const w = wrapUntrusted(`file:${String(p.args.path)}`, buf.toString("utf8"));
    return { ok: true, source: "device", path: p.args.path, size: buf.length, sha256: sha256Hex(buf), content: w.content, injectionSignals: w.signals, truncated: w.truncated };
  }
  if (op === "fs.list" || op === "fs.search") {
    const w = wrapUntrusted(`${op}:${String(p.args.path)}`, JSON.stringify(data));
    return { ok: true, source: "device", result: w.content, injectionSignals: w.signals };
  }
  if (op === "browser.read" || op === "browser.tabs") {
    const w = wrapUntrusted(`browser:${op}`, JSON.stringify(data));
    return { ok: true, source: "browser", result: w.content, injectionSignals: w.signals };
  }
  if (op === "cmd.run") {
    const out = wrapUntrusted("command-output", `exit ${String(data.exitCode)}\n${String(data.stdout ?? "")}\n${String(data.stderr ?? "")}`.slice(0, 60_000));
    return { ok: true, exitCode: data.exitCode, output: out.content, injectionSignals: out.signals };
  }
  if (op === "sync.push") {
    const ok = await app.kz.database.withOrg(p.orgId, async (tx) => {
      const [row] = await tx.select().from(syncFiles).where(and(eq(syncFiles.deviceId, d.id), eq(syncFiles.path, String(p.args.path)))).limit(1);
      return row && row.sha256 === data.sha256 ? row : null;
    });
    return ok ? { ok: true, synced: true, path: ok.path, sha256: ok.sha256, size: ok.size, version: ok.version, expiresAt: iso(ok.expiresAt) } : deny("sync_failed", "The device did not complete the upload");
  }
  void policy;
  return { ok: true, ...data };
}

async function serverOp(app: FastifyInstance, p: ExecParams, d: Dev, policy: DesktopPolicy): Promise<R> {
  const { database } = app.kz;
  const note = "Working on the synced copy on the Kazini server; changes come back to the person as proposals.";
  return database.withOrg(p.orgId, async (tx) => {
    const path = String(p.args.path ?? "");
    if (p.tool === "list_files") {
      const rows = await tx.select({ path: syncFiles.path, size: syncFiles.size, version: syncFiles.version, sha256: syncFiles.sha256 }).from(syncFiles).where(and(eq(syncFiles.deviceId, d.id), sql`${syncFiles.path} like ${path.replace(/[%_\\]/g, "\\$&").replace(/\/$/, "") + "/%"}`)).limit(500);
      return { ok: true, source: "server_copy", files: rows, note };
    }
    if (p.tool === "read_file") {
      const w = await workingCopy(app, tx, d, path);
      if (!w) return deny("not_synced", "That file has not been copied to the server, and the computer is not available.");
      if (!isText(w.data)) return { ok: true, source: "server_copy", path, binary: true, size: w.data.length, sha256: sha256Hex(w.data), proposed: w.proposed, note };
      const wr = wrapUntrusted(`file:${path}`, w.data.toString("utf8"));
      return { ok: true, source: "server_copy", path, size: w.data.length, sha256: sha256Hex(w.data), content: wr.content, injectionSignals: wr.signals, proposed: w.proposed, note };
    }
    if (p.tool === "search") {
      const q = String(p.args.query ?? "").toLowerCase();
      if (!q) return deny("invalid_input", "query is required");
      const rows = await tx.select().from(syncFiles).where(and(eq(syncFiles.deviceId, d.id), sql`${syncFiles.path} like ${path.replace(/[%_\\]/g, "\\$&").replace(/\/$/, "") + "/%"}`)).limit(300);
      const hits: Array<{ path: string; line: number; text: string }> = [];
      for (const r of rows) {
        const buf = await readSync(app, tx, p.orgId, r);
        if (!isText(buf)) continue;
        buf.toString("utf8").split("\n").forEach((l, i) => { if (hits.length < 100 && l.toLowerCase().includes(q)) hits.push({ path: r.path, line: i + 1, text: l.slice(0, 200) }); });
      }
      const wr = wrapUntrusted("search", JSON.stringify(hits));
      return { ok: true, source: "server_copy", result: wr.content, injectionSignals: wr.signals, note };
    }
    if (p.tool === "write_file") {
      if (typeof p.args.content !== "string") return deny("invalid_input", "content (string) is required");
      const env: PathEnv = { home: "/", caseInsensitive: false };
      const [known] = await tx.select({ id: syncFiles.id }).from(syncFiles).where(and(eq(syncFiles.deviceId, d.id), eq(syncFiles.path, path))).limit(1);
      const grants = await activeGrants(tx, p.orgId, d.id);
      const info = hubOf(app).info(d.id);
      const acc = checkAccess(grants, path, "write", { ...env, home: info?.home || "/home/user", caseInsensitive: /win|darwin|mac/i.test(d.os) });
      if (!acc.ok) return deny(acc.reason === "deny-list" ? "deny_list" : "not_granted", `${acc.detail}. Proposals can only target a folder with write access.`);
      if (!known && !acc.ok) return deny("not_granted", "No write access");
      if (policy.allowedFolders.length && !inside(acc.path, policy.allowedFolders, env)) return deny("policy", "Your organisation does not allow that folder.");
      try {
        const r = await createProposal(app, tx, d, policy, { path: acc.path, data: Buffer.from(p.args.content, "utf8"), runId: p.runId, hireId: p.hireId });
        return { ok: true, ...r, note: "Saved as a proposal. The person approves it before anything on their computer is replaced." };
      } catch (e) { if (e instanceof SyncRejected) return deny(e.code, e.message); throw e; }
    }
    return deny("unsupported", "Not available on the server copy");
  });
}

export function deviceOut(d: Dev, hub: DeviceHub) {
  const online = hub.online(d.id);
  const i = hub.info(d.id);
  return {
    id: d.id, hireId: d.hireId, ownerId: d.ownerId, name: d.name, os: d.os, appVersion: d.appVersion, tier: d.tier, status: d.status, online,
    filesSync: d.filesSync, machineControl: d.machineControl, screenControl: d.screenControl, permsExpiresAt: iso(d.permsExpiresAt), permsActive: permsActive(d), killed: d.killed,
    grantVersion: d.grantVersion, lastSeenAt: iso(d.lastSeenAt), createdAt: iso(d.createdAt), revokedAt: iso(d.revokedAt),
    capabilities: online ? { extension: !!i?.extension, nativeDialog: !!i?.nativeDialog } : null,
  };
}
export type { Vault };
