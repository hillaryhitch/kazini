/** Desktop Link routes (docs/DESKTOP-LINK.md section 8): pairing, devices, permissions, folder grants, prompts, proposals, policy, sync upload, runtime bridge. */
import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { INTERNAL_TOKEN_HEADER, Uuid } from "@kazini/shared";
import { isDenied, newPairingCode, normalizePairingCode, normalizePath, sha256Hex } from "@kazini/link-core";
import type { Tx } from "../db/client.js";
import { agentTemplates, deviceGrants, devicePairings, devicePrompts, deviceSessions, devices, hireRequests, hires, notifications, orgs, syncFiles, syncJobs, users, writeBackProposals } from "../db/schema.js";
import { requireOrg } from "../lib/auth.js";
import { AppError, badRequest, forbidden, notFound, parse, unauthorized } from "../lib/errors.js";
import { gatewayEndpoints } from "./gateway-keys.js";
import { safeEqual } from "../lib/crypto.js";
import { resolveDesktopWaits } from "../lib/desktop-runs.js";
import { notifyUser } from "../lib/notify.js";
import { hubOf } from "../lib/device-hub.js";
import { limitsFor, quotaCheck, rateCheck, recordBytes } from "../lib/bandwidth.js";
import {
  DESKTOP_TOOLS, DesktopPolicy, SyncRejected, agentExec, applyProposal, decidePrompt, deviceOut, desktopPolicy, drainQueue, isText, loadPolicy, notifyOwner, permsActive, pushState, readSync,
  recordTrail, reconnectSummary, storeSyncFile, uploadDone, uploadExpected, type DesktopTool,
} from "../lib/devices.js";
import type { OrgAuth } from "../lib/context.js";

const isAdmin = (role: string) => role === "owner" || role === "admin";
const PAIRING_TTL_MS = 15 * 60_000;
const Id = z.object({ id: Uuid });

export async function deviceRoutes(app: FastifyInstance) {
  const { database, config } = app.kz;
  const hub = hubOf(app);
  hub.attach();
  hub.onConnected = (deviceId, orgId) => { void (async () => {
    // A companion starts closed (killed, no grants) until the server tells it the current state, so send that before anything else.
    await database.withOrg(orgId, async (tx) => { const [d] = await tx.select().from(devices).where(eq(devices.id, deviceId)).limit(1); if (d && d.status === "active") await pushState(app, tx, d); });
    await reconnectSummary(app, orgId, deviceId); await drainQueue(app, orgId, deviceId);
  })().catch((e) => app.log.warn({ err: e }, "device reconnect work failed")); };
  hub.onPromptDecision = (deviceId, orgId, d) => { void database.withOrg(orgId, async (tx) => {
    const [p] = await tx.select({ deviceId: devicePrompts.deviceId }).from(devicePrompts).where(eq(devicePrompts.id, d.promptId)).limit(1);
    if (p?.deviceId !== deviceId) return; // a device can only answer its own prompts
    await decidePrompt(app, tx, orgId, d.promptId, { userId: null, via: "device" }, d.decision, d.scope ?? "once");
  }).then(() => resolveDesktopWaits(app.kz, orgId)).catch((e) => app.log.warn({ err: e }, "device prompt decision failed")); };
  // The offline queue worker: retry approved write-backs for every connected device.
  const queueTimer = setInterval(() => { for (const id of hubDevices()) void drainQueue(app, id.orgId, id.deviceId).catch(() => {}); }, 30_000);
  queueTimer.unref();
  app.addHook("onClose", async () => clearInterval(queueTimer));
  const hubDevices = () => [...(hub as unknown as { conns: Map<string, { orgId: string; deviceId: string }> }).conns.values()].map((c) => ({ orgId: c.orgId, deviceId: c.deviceId }));

  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: 2 * 1024 * 1024 }, (_req, body, done) => done(null, body));

  const apiBase = (req: FastifyRequest) => config.DEVICE_PUBLIC_URL?.replace(/\/+$/, "") ?? gatewayEndpoints(undefined, req).base;

  async function ownedDevice(tx: Tx, a: OrgAuth, id: string, opts: { adminOk?: boolean } = {}) {
    const [d] = await tx.select().from(devices).where(and(eq(devices.orgId, a.orgId), eq(devices.id, id))).limit(1);
    if (!d) throw notFound("Device");
    if (d.ownerId !== a.userId && !(opts.adminOk && isAdmin(a.role))) throw forbidden("Only the person who paired this computer can do that");
    return d;
  }
  async function hireAccess(tx: Tx, a: OrgAuth, hireId: string) {
    const [h] = await tx.select({ h: hires, features: agentTemplates.features, name: agentTemplates.name }).from(hires)
      .innerJoin(agentTemplates, eq(agentTemplates.id, hires.templateId)).where(and(eq(hires.orgId, a.orgId), eq(hires.id, hireId))).limit(1);
    if (!h) throw notFound("Hire");
    if (!h.features.includes("desktop")) throw badRequest("This agent does not work with a computer");
    if (!isAdmin(a.role)) {
      const [r] = await tx.select({ id: hireRequests.id }).from(hireRequests).where(and(eq(hireRequests.orgId, a.orgId), eq(hireRequests.hireId, hireId), eq(hireRequests.requestedBy, a.userId))).limit(1);
      if (!r && h.h.hiredBy !== a.userId) throw forbidden("Only the person this agent was hired for, or an admin, can pair a computer");
    }
    return h.h;
  }

  // ---------------------------------------------------------------- pairing
  app.post("/v1/devices/pairings", { config: { permission: "hires.request", action: "devices.pairing.create" } }, async (req, reply) => {
    const a = requireOrg(req);
    const body = parse(z.object({ hireId: Uuid }), req.body);
    const code = newPairingCode();
    const out = await database.withOrg(a.orgId, async (tx) => {
      const policy = await loadPolicy(tx, a.orgId);
      if (!policy.filesSyncEnabled && !policy.machineControlEnabled) throw forbidden("Your administrator has turned off computer access");
      await hireAccess(tx, a, body.hireId);
      await tx.update(devicePairings).set({ status: "cancelled" }).where(and(eq(devicePairings.orgId, a.orgId), eq(devicePairings.userId, a.userId), eq(devicePairings.hireId, body.hireId), eq(devicePairings.status, "pending")));
      const [p] = await tx.insert(devicePairings).values({ orgId: a.orgId, userId: a.userId, hireId: body.hireId, codeHash: sha256Hex(code), expiresAt: new Date(Date.now() + PAIRING_TTL_MS) }).returning();
      return p!;
    });
    const base = apiBase(req);
    req.audit = { targetType: "device_pairing", targetId: out.id };
    return reply.status(201).send({
      pairingId: out.id, code, expiresAt: out.expiresAt.toISOString(),
      link: `${config.WEB_ORIGIN.replace(/\/+$/, "")}/pair?code=${encodeURIComponent(code)}`,
      deepLink: `kazini://pair?code=${encodeURIComponent(code)}&server=${encodeURIComponent(base)}`,
      server: base,
    });
  });

  app.get("/v1/devices/pairings/:id", { config: { permission: "hires.request" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(Id, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const [p] = await tx.select().from(devicePairings).where(and(eq(devicePairings.orgId, a.orgId), eq(devicePairings.id, id))).limit(1);
      if (!p || p.userId !== a.userId) throw notFound("Pairing");
      const expired = p.status === "pending" && p.expiresAt.getTime() <= Date.now();
      return { id: p.id, status: expired ? "expired" : p.status, expiresAt: p.expiresAt.toISOString(), deviceId: p.deviceId };
    });
  });

  /** Public, code gated. The companion (or the Tier 0 pairing page) sends its fresh public key and gets a device token. */
  app.post("/v1/devices/pair", { config: { public: true, csrf: false, action: "devices.pair", rateLimit: { max: config.DEVICE_PAIR_RATE_LIMIT_MAX, timeWindow: "1 minute" } } }, async (req, reply) => {
    const b = parse(z.object({ code: z.string().max(40), name: z.string().max(80).default(""), os: z.string().max(60).default(""), version: z.string().max(40).default(""), publicKey: z.string().min(20).max(400), tier: z.union([z.literal(0), z.literal(1)]).default(1) }), req.body);
    const code = normalizePairingCode(b.code);
    const bad = () => new AppError(400, "invalid_code", "That pairing code is invalid or has expired. Ask for a new link.");
    if (!code) throw bad();
    const rows = await database.db.execute<{ id: string; org_id: string; user_id: string; hire_id: string; status: string; expires_at: Date; attempts: number }>(sql`select * from kz_pairing_lookup(${sha256Hex(code)})`);
    const pr = rows[0];
    if (!pr || pr.status !== "pending" || new Date(pr.expires_at).getTime() <= Date.now() || pr.attempts >= 5) throw bad();
    const token = randomBytes(32).toString("base64url");
    const dev = await database.withOrg(pr.org_id, async (tx) => {
      const [claimed] = await tx.update(devicePairings).set({ status: "redeemed", attempts: sql`${devicePairings.attempts} + 1` }).where(and(eq(devicePairings.id, pr.id), eq(devicePairings.status, "pending"))).returning({ id: devicePairings.id });
      if (!claimed) return null; // lost a race: the code is single use
      const [d] = await tx.insert(devices).values({ orgId: pr.org_id, ownerId: pr.user_id, hireId: pr.hire_id, name: b.name || b.os || "My computer", os: b.os, appVersion: b.version, tier: b.tier, publicKey: b.publicKey, tokenHash: sha256Hex(token) }).returning();
      await tx.update(devicePairings).set({ deviceId: d!.id }).where(eq(devicePairings.id, pr.id));
      await notifyUser(app, tx, { orgId: pr.org_id, userId: pr.user_id, event: "device", title: "A computer was paired", body: `${d!.name} is connected with every permission off. Choose what it may do on the Devices page.`, link: "/devices" });
      return d!;
    });
    if (!dev) throw bad();
    req.audit = { orgId: pr.org_id, userId: pr.user_id, targetType: "device", targetId: dev.id };
    const base = apiBase(req);
    return reply.status(201).send({ deviceId: dev.id, deviceToken: token, serverPublicKey: hub.publicKey, wsUrl: base.replace(/^http/, "ws") + "/device/ws", apiBase: base, permissions: { filesSync: false, machineControl: false, screenControl: false } });
  });

  // ---------------------------------------------------------------- listing and detail
  app.get("/v1/devices", { config: { permission: "hires.request" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select().from(devices).where(and(eq(devices.orgId, a.orgId), eq(devices.ownerId, a.userId))).orderBy(desc(devices.createdAt));
      return { devices: rows.map((d) => deviceOut(d, hub)), serverPublicKey: hub.publicKey };
    });
  });

  app.get("/v1/devices/admin", { config: { permission: "catalog.manage" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select({ d: devices, ownerEmail: users.email, ownerName: users.name }).from(devices).innerJoin(users, eq(users.id, devices.ownerId)).where(eq(devices.orgId, a.orgId)).orderBy(desc(devices.createdAt)).limit(500);
      const policy = await loadPolicy(tx, a.orgId);
      return { policy, devices: rows.map((r) => ({ ...deviceOut(r.d, hub), ownerEmail: r.ownerEmail, ownerName: r.ownerName })) };
    });
  });

  app.get("/v1/devices/policy", { config: { permission: "catalog.manage" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => ({ policy: await loadPolicy(tx, a.orgId) }));
  });
  app.put("/v1/devices/policy", { config: { permission: "catalog.manage", action: "devices.policy.update" } }, async (req) => {
    const a = requireOrg(req);
    const policy = parse(DesktopPolicy, req.body);
    for (const f of policy.allowedFolders) if (!normalizePath(f, { home: "/" })) throw badRequest(`Not an absolute folder: ${f}`);
    return database.withOrg(a.orgId, async (tx) => {
      const [o] = await tx.select({ settings: orgs.settings }).from(orgs).where(eq(orgs.id, a.orgId)).limit(1);
      await tx.update(orgs).set({ settings: { ...(o?.settings ?? {}), desktop: policy } }).where(eq(orgs.id, a.orgId));
      // Push the new limits to every connected device of the org.
      const ds = await tx.select().from(devices).where(and(eq(devices.orgId, a.orgId), eq(devices.status, "active")));
      for (const d of ds) { const [n] = await tx.update(devices).set({ grantVersion: sql`${devices.grantVersion} + 1` }).where(eq(devices.id, d.id)).returning(); await pushState(app, tx, n!); }
      req.audit = { targetType: "org", targetId: a.orgId };
      return { policy };
    });
  });

  app.get("/v1/devices/:id", { config: { permission: "hires.request" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(Id, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const d = await ownedDevice(tx, a, id);
      const grants = await tx.select().from(deviceGrants).where(and(eq(deviceGrants.deviceId, id), isNull(deviceGrants.revokedAt))).orderBy(deviceGrants.path);
      const sessions = await tx.select().from(deviceSessions).where(eq(deviceSessions.deviceId, id)).orderBy(desc(deviceSessions.connectedAt)).limit(10);
      const jobs = await tx.select().from(syncJobs).where(eq(syncJobs.deviceId, id)).orderBy(desc(syncJobs.createdAt)).limit(20);
      const files = await tx.select({ path: syncFiles.path, size: syncFiles.size, version: syncFiles.version, expiresAt: syncFiles.expiresAt }).from(syncFiles).where(eq(syncFiles.deviceId, id)).orderBy(syncFiles.path).limit(200);
      const policy = await loadPolicy(tx, a.orgId);
      return {
        device: deviceOut(d, hub), policy: { filesSyncEnabled: policy.filesSyncEnabled, machineControlEnabled: policy.machineControlEnabled, screenControlEnabled: policy.screenControlEnabled, retentionDays: policy.retentionDays, maxFileMb: policy.maxFileMb, requireApprovalForWrites: policy.requireApprovalForWrites, allowedFolders: policy.allowedFolders },
        grants: grants.map((g) => ({ id: g.id, path: g.path, read: g.canRead, write: g.canWrite, delete: g.canDelete, expiresAt: g.expiresAt?.toISOString() ?? null })),
        sessions: sessions.map((s) => ({ id: s.id, connectedAt: s.connectedAt.toISOString(), disconnectedAt: s.disconnectedAt?.toISOString() ?? null, ip: s.ip, appVersion: s.appVersion })),
        activity: jobs.map((j) => ({ id: j.id, kind: j.kind, status: j.status, path: j.path, bytes: j.bytes, at: j.createdAt.toISOString() })),
        files: files.map((f) => ({ path: f.path, size: f.size, version: f.version, expiresAt: f.expiresAt.toISOString() })),
      };
    });
  });

  // ---------------------------------------------------------------- permissions, grants, revoke, kill
  app.patch("/v1/devices/:id", { config: { permission: "hires.request", action: "devices.update" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(Id, req.params, "params");
    const b = parse(z.object({ name: z.string().min(1).max(80).optional(), filesSync: z.boolean().optional(), machineControl: z.boolean().optional(), screenControl: z.boolean().optional(), permsExpiresAt: z.string().datetime().nullable().optional() }), req.body);
    return database.withOrg(a.orgId, async (tx) => {
      const d = await ownedDevice(tx, a, id);
      if (d.status !== "active") throw badRequest("This device was revoked");
      const policy = await loadPolicy(tx, a.orgId);
      if (b.filesSync && !policy.filesSyncEnabled) throw forbidden('Your administrator has turned off "Download and work on our server"');
      if ((b.machineControl || b.screenControl) && !policy.machineControlEnabled) throw forbidden('Your administrator has turned off "Work on my machine remotely"');
      if (b.screenControl && !policy.screenControlEnabled) throw forbidden("Your administrator has turned off screen and keyboard control");
      if (b.permsExpiresAt && new Date(b.permsExpiresAt).getTime() <= Date.now()) throw badRequest("The expiry must be in the future");
      const set: Partial<typeof devices.$inferInsert> = { grantVersion: d.grantVersion + 1 };
      if (b.name !== undefined) set.name = b.name;
      if (b.filesSync !== undefined) set.filesSync = b.filesSync;
      if (b.machineControl !== undefined) { set.machineControl = b.machineControl; if (!b.machineControl) set.screenControl = false; }
      if (b.screenControl !== undefined && (b.machineControl ?? d.machineControl)) set.screenControl = b.screenControl;
      if (b.screenControl && !(b.machineControl ?? d.machineControl)) throw badRequest("Screen control needs \"Work on my machine remotely\" on");
      if (b.permsExpiresAt !== undefined) set.permsExpiresAt = b.permsExpiresAt ? new Date(b.permsExpiresAt) : null;
      const [n] = await tx.update(devices).set(set).where(eq(devices.id, id)).returning();
      await pushState(app, tx, n!);
      await recordTrail(app, tx, n!, { kind: "decision", actor: "human", summary: `Permissions changed on ${n!.name}: files.sync ${n!.filesSync ? "on" : "off"}, machine.control ${n!.machineControl ? "on" : "off"}, screen ${n!.screenControl ? "on" : "off"}`, data: { deviceId: id, filesSync: n!.filesSync, machineControl: n!.machineControl, screenControl: n!.screenControl, expiresAt: n!.permsExpiresAt?.toISOString() ?? null } });
      req.audit = { targetType: "device", targetId: id, data: { filesSync: n!.filesSync, machineControl: n!.machineControl, screenControl: n!.screenControl } };
      return { device: deviceOut(n!, hub) };
    });
  });

  const GrantIn = z.object({ path: z.string().min(1).max(500), read: z.boolean().default(true), write: z.boolean().default(false), delete: z.boolean().default(false), expiresAt: z.string().datetime().nullable().optional() });
  app.put("/v1/devices/:id/grants", { config: { permission: "hires.request", action: "devices.grants.set" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(Id, req.params, "params");
    const b = parse(z.object({ grants: z.array(GrantIn).max(50) }), req.body);
    return database.withOrg(a.orgId, async (tx) => {
      const d = await ownedDevice(tx, a, id);
      if (d.status !== "active") throw badRequest("This device was revoked");
      const policy = await loadPolicy(tx, a.orgId);
      const env = { home: hub.info(id)?.home || "/home/user", caseInsensitive: /win|darwin|mac/i.test(d.os) };
      const clean = b.grants.map((g) => {
        const p = normalizePath(g.path, env);
        if (!p || p === "/" || /^[A-Za-z]:$/.test(p)) throw badRequest(`Pick a specific folder, not the whole disk: ${g.path}`);
        const denied = isDenied(p, env);
        if (denied) throw badRequest(`${g.path} can never be shared (${denied})`);
        if (policy.allowedFolders.length && !policy.allowedFolders.some((f) => { const n = normalizePath(f, env); return !!n && (p === n || p.startsWith(n.replace(/\/$/, "") + "/")); })) throw forbidden(`Your administrator only allows folders inside: ${policy.allowedFolders.join(", ")}`);
        if (g.expiresAt && new Date(g.expiresAt).getTime() <= Date.now()) throw badRequest("A grant expiry must be in the future");
        return { ...g, path: p };
      });
      await tx.update(deviceGrants).set({ revokedAt: new Date() }).where(and(eq(deviceGrants.deviceId, id), isNull(deviceGrants.revokedAt)));
      if (clean.length) await tx.insert(deviceGrants).values(clean.map((g) => ({ orgId: a.orgId, deviceId: id, path: g.path, canRead: g.read, canWrite: g.write, canDelete: g.delete, expiresAt: g.expiresAt ? new Date(g.expiresAt) : null, createdBy: a.userId })));
      const [n] = await tx.update(devices).set({ grantVersion: d.grantVersion + 1 }).where(eq(devices.id, id)).returning();
      await pushState(app, tx, n!);
      await recordTrail(app, tx, n!, { kind: "decision", actor: "human", summary: `Folder access changed on ${n!.name}: ${clean.map((g) => `${g.path} (${[g.read && "read", g.write && "write", g.delete && "delete"].filter(Boolean).join("/")})`).join(", ") || "none"}`, data: { deviceId: id, folders: clean.map((g) => g.path) } });
      req.audit = { targetType: "device", targetId: id, data: { folders: clean.length } };
      return { grants: clean };
    });
  });

  async function revokeCore(tx: Tx, d: typeof devices.$inferSelect, by: string | null, why: string) {
    const id = d.id;
    await tx.update(devices).set({ status: "revoked", revokedAt: new Date(), revokedBy: by, filesSync: false, machineControl: false, screenControl: false, grantVersion: d.grantVersion + 1 }).where(eq(devices.id, id));
    await tx.update(deviceGrants).set({ revokedAt: new Date() }).where(and(eq(deviceGrants.deviceId, id), isNull(deviceGrants.revokedAt)));
    await tx.update(devicePrompts).set({ status: "expired" }).where(and(eq(devicePrompts.deviceId, id), eq(devicePrompts.status, "pending")));
    await tx.update(writeBackProposals).set({ status: "expired", result: { reason: "device revoked" } }).where(and(eq(writeBackProposals.deviceId, id), inArray(writeBackProposals.status, ["pending", "approved"])));
    await tx.delete(syncFiles).where(eq(syncFiles.deviceId, id));
    await recordTrail(app, tx, d, { kind: "policy.denied", actor: by ? "human" : "system", summary: `Device ${d.name} was revoked (${why}); its server copies were deleted`, data: { deviceId: id, by } });
    hub.kick(id, "revoked");
    return { ok: true };
  }
  async function doRevoke(a: OrgAuth, id: string, why: string) {
    return database.withOrg(a.orgId, async (tx) => revokeCore(tx, await ownedDevice(tx, a, id, { adminOk: true }), a.userId, why));
  }
  /** The tray menu's "Disconnect": the computer itself, proving itself with its device token, asks the server to stop trusting it. */
  app.post("/v1/devices/:id/disconnect", { config: { public: true, csrf: false, action: "devices.disconnect", rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const { id } = parse(Id, req.params, "params");
    const dev = await deviceFromToken(req, id);
    req.audit = { orgId: dev.orgId, targetType: "device", targetId: id };
    return database.withOrg(dev.orgId, async (tx) => {
      const [d] = await tx.select().from(devices).where(eq(devices.id, id)).limit(1);
      if (!d) throw notFound("Device");
      return revokeCore(tx, d, null, "disconnected from the computer itself");
    });
  });
  app.post("/v1/devices/:id/revoke", { config: { permission: "hires.request", action: "devices.revoke" } }, async (req) => {
    const a = requireOrg(req); const { id } = parse(Id, req.params, "params");
    req.audit = { targetType: "device", targetId: id };
    return doRevoke(a, id, isAdmin(a.role) ? "owner or admin" : "owner");
  });

  app.post("/v1/devices/:id/kill", { config: { permission: "hires.request", action: "devices.kill" } }, async (req) => {
    const a = requireOrg(req); const { id } = parse(Id, req.params, "params");
    const { killed } = parse(z.object({ killed: z.boolean() }), req.body);
    return database.withOrg(a.orgId, async (tx) => {
      const d = await ownedDevice(tx, a, id, { adminOk: killed }); // an admin may stop a device, only the owner turns it back on
      const [n] = await tx.update(devices).set({ killed, grantVersion: d.grantVersion + 1 }).where(eq(devices.id, id)).returning();
      // Stopping is immediate: tell the device first, then drop pending work.
      await pushState(app, tx, n!);
      if (killed) { await tx.update(devicePrompts).set({ status: "expired" }).where(and(eq(devicePrompts.deviceId, id), eq(devicePrompts.status, "pending"))); }
      await recordTrail(app, tx, n!, { kind: "policy.denied", actor: "human", summary: `Kill switch ${killed ? "turned on" : "turned off"} for ${n!.name}`, data: { deviceId: id, killed } });
      req.audit = { targetType: "device", targetId: id, data: { killed } };
      return { device: deviceOut(n!, hub) };
    });
  });

  // ---------------------------------------------------------------- prompts
  app.get("/v1/devices/prompts", { config: { permission: "hires.request" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select({ p: devicePrompts, deviceName: devices.name }).from(devicePrompts).innerJoin(devices, eq(devices.id, devicePrompts.deviceId))
        .where(and(eq(devicePrompts.orgId, a.orgId), eq(devices.ownerId, a.userId), eq(devicePrompts.status, "pending"), sql`${devicePrompts.expiresAt} > now()`)).orderBy(desc(devicePrompts.createdAt)).limit(50);
      return { prompts: rows.map((r) => ({ id: r.p.id, deviceId: r.p.deviceId, deviceName: r.deviceName, kind: r.p.kind, summary: String((r.p.detail as { summary?: string }).summary ?? ""), detail: { path: (r.p.detail as any).path, folder: (r.p.detail as any).folder, command: (r.p.detail as any).command }, runId: r.p.runId, expiresAt: r.p.expiresAt.toISOString(), createdAt: r.p.createdAt.toISOString() })) };
    });
  });
  app.post("/v1/devices/prompts/:id/decide", { config: { permission: "hires.request", action: "devices.prompt.decide" } }, async (req) => {
    const a = requireOrg(req); const { id } = parse(Id, req.params, "params");
    const b = parse(z.object({ decision: z.enum(["approved", "rejected"]), scope: z.enum(["once", "task", "always"]).default("once") }), req.body);
    const out = await database.withOrg(a.orgId, async (tx) => {
      const [p] = await tx.select().from(devicePrompts).where(and(eq(devicePrompts.orgId, a.orgId), eq(devicePrompts.id, id))).limit(1);
      if (!p) throw notFound("Prompt");
      await ownedDevice(tx, a, p.deviceId);
      const r = await decidePrompt(app, tx, a.orgId, id, { userId: a.userId, via: "web" }, b.decision, b.scope);
      req.audit = { targetType: "device_prompt", targetId: id, data: { decision: b.decision, scope: b.scope } };
      return { id: r.id, status: r.status, scope: r.scope };
    });
    await resolveDesktopWaits(app.kz, a.orgId); // a run waiting on this answer resumes (or ends cleanly if it was declined)
    return out;
  });

  // ---------------------------------------------------------------- write-back proposals
  const propOut = (p: typeof writeBackProposals.$inferSelect, deviceName?: string) => ({ id: p.id, deviceId: p.deviceId, deviceName, path: p.path, kind: p.kind, status: p.status, result: p.result, newSha256: p.newSha256, baseSha256: p.baseSha256, createdAt: p.createdAt.toISOString(), decidedAt: p.decidedAt?.toISOString() ?? null, appliedAt: p.appliedAt?.toISOString() ?? null, expiresAt: p.expiresAt.toISOString() });
  app.get("/v1/devices/proposals", { config: { permission: "hires.request" } }, async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ status: z.enum(["pending", "approved", "applied", "rejected", "conflict", "kept_both", "failed", "expired"]).optional() }), req.query, "query");
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select({ p: writeBackProposals, deviceName: devices.name }).from(writeBackProposals).innerJoin(devices, eq(devices.id, writeBackProposals.deviceId))
        .where(and(eq(writeBackProposals.orgId, a.orgId), eq(devices.ownerId, a.userId), q.status ? eq(writeBackProposals.status, q.status) : sql`true`)).orderBy(desc(writeBackProposals.createdAt)).limit(100);
      return { proposals: rows.map((r) => propOut(r.p, r.deviceName)) };
    });
  });
  app.get("/v1/devices/proposals/:id", { config: { permission: "hires.request" } }, async (req) => {
    const a = requireOrg(req); const { id } = parse(Id, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const [p] = await tx.select().from(writeBackProposals).where(and(eq(writeBackProposals.orgId, a.orgId), eq(writeBackProposals.id, id))).limit(1);
      if (!p) throw notFound("Proposal");
      const d = await ownedDevice(tx, a, p.deviceId);
      const data = Buffer.from(await app.kz.vault.decrypt(p.sealed, `kazini:sync:${a.orgId}:${p.id}`), "base64");
      return { ...propOut(p, d.name), diff: p.diff, preview: isText(data) ? data.toString("utf8").slice(0, 20_000) : null, size: data.length };
    });
  });
  app.post("/v1/devices/proposals/:id/decide", { config: { permission: "hires.request", action: "devices.proposal.decide" } }, async (req) => {
    const a = requireOrg(req); const { id } = parse(Id, req.params, "params");
    const { decision } = parse(z.object({ decision: z.enum(["approved", "rejected"]) }), req.body);
    const state = await database.withOrg(a.orgId, async (tx) => {
      const [p] = await tx.select().from(writeBackProposals).where(and(eq(writeBackProposals.orgId, a.orgId), eq(writeBackProposals.id, id))).limit(1);
      if (!p) throw notFound("Proposal");
      const d = await ownedDevice(tx, a, p.deviceId);
      if (p.status !== "pending") throw badRequest(`This proposal is already ${p.status}`);
      await tx.update(writeBackProposals).set({ status: decision, decidedBy: a.userId, decidedAt: new Date() }).where(eq(writeBackProposals.id, id));
      await recordTrail(app, tx, d, { runId: p.runId, kind: "approval.decided", actor: "human", summary: `${decision === "approved" ? "Approved" : "Rejected"} a proposed change to ${p.path}`, data: { proposalId: id, decision, path: p.path } });
      return { orgId: a.orgId };
    });
    req.audit = { targetType: "write_back_proposal", targetId: id, data: { decision } };
    // Apply at once if the computer is online; otherwise it waits in the offline queue.
    const status = decision === "approved" ? await applyProposal(app, state.orgId, id) : "rejected";
    return { id, status, queued: status === "approved" };
  });

  // ---------------------------------------------------------------- notifications
  app.get("/v1/devices/notifications", { config: { permission: "hires.request" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select().from(notifications).where(and(eq(notifications.orgId, a.orgId), eq(notifications.userId, a.userId))).orderBy(desc(notifications.createdAt)).limit(50);
      return { unread: rows.filter((r) => !r.readAt).length, notifications: rows.map((n) => ({ id: n.id, kind: n.kind, title: n.title, body: n.body, link: n.link, read: !!n.readAt, createdAt: n.createdAt.toISOString() })) };
    });
  });
  app.post("/v1/devices/notifications/read", { config: { permission: "hires.request", action: "devices.notifications.read" } }, async (req) => {
    const a = requireOrg(req);
    await database.withOrg(a.orgId, (tx) => tx.update(notifications).set({ readAt: new Date() }).where(and(eq(notifications.orgId, a.orgId), eq(notifications.userId, a.userId), isNull(notifications.readAt))));
    req.audit = { skip: true };
    return { ok: true };
  });

  // ---------------------------------------------------------------- device-authenticated upload (resumable)
  const uploads = new Map<string, { chunks: Buffer[]; received: number; total: number }>();
  async function deviceFromToken(req: FastifyRequest, id: string) {
    const h = String(req.headers.authorization ?? "");
    const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
    if (!token) throw unauthorized("Device token required");
    const rows = await database.db.execute<{ id: string; org_id: string; status: string }>(sql`select id, org_id, status from kz_device_lookup(${sha256Hex(token)})`);
    const r = rows[0];
    if (!r || r.id !== id || r.status !== "active") throw unauthorized("Device token is not valid");
    return { orgId: r.org_id, id: r.id };
  }
  const UploadQ = z.object({ path: z.string().min(1).max(4096), offset: z.coerce.number().int().min(0).default(0), total: z.coerce.number().int().min(0).max(200 * 1024 * 1024).optional(), sha: z.string().length(64).optional() });
  app.head("/v1/devices/:id/sync/files", { config: { public: true } }, async (req, reply) => {
    const { id } = parse(Id, req.params, "params");
    const q = parse(UploadQ.pick({ path: true }), req.query, "query");
    await deviceFromToken(req, id);
    return reply.header("x-kz-received", String(uploads.get(`${id}|${q.path}`)?.received ?? 0)).status(204).send();
  });
  app.put("/v1/devices/:id/sync/files", { config: { public: true, csrf: false, action: "devices.sync.upload", rateLimit: { max: 600, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { id } = parse(Id, req.params, "params");
    const q = parse(UploadQ, req.query, "query");
    const dev = await deviceFromToken(req, id);
    const chunk = req.body as Buffer;
    if (!Buffer.isBuffer(chunk)) throw badRequest("Send the file bytes as application/octet-stream");
    if (!uploadExpected(id, q.path)) throw forbidden("The server did not ask this computer to upload that file");
    const key = `${id}|${q.path}`;
    const total = q.total ?? q.offset + chunk.length;
    const policyCheck = await database.withOrg(dev.orgId, async (tx) => {
      const [d] = await tx.select().from(devices).where(eq(devices.id, id)).limit(1);
      const policy = await loadPolicy(tx, dev.orgId);
      if (!d || !permsActive(d) || !d.filesSync || !policy.filesSyncEnabled) throw forbidden('"Download and work on our server" is off for this computer');
      if (total > policy.maxFileMb * 1_048_576) throw new SyncRejected("file_too_large", `File is over the ${policy.maxFileMb} MB limit`);
      return { d, policy };
    });
    let u = uploads.get(key);
    if (q.offset === 0) { u = { chunks: [], received: 0, total }; uploads.set(key, u); }
    if (!u || u.received !== q.offset) return reply.status(409).send({ error: { code: "offset_mismatch", message: "Resume from the offset the server reports" }, received: u?.received ?? 0 });
    const lim = limitsFor(policyCheck.policy, config, "up");
    const gate = await database.withOrg(dev.orgId, async (tx) => {
      const qv = await quotaCheck(tx, dev.orgId, id, "up", chunk.length, lim);
      if (!qv.ok) return qv;
      const rv = rateCheck(dev.orgId, id, "up", chunk.length, lim);
      if (rv.ok) await recordBytes(tx, dev.orgId, id, "up", chunk.length);
      return rv;
    });
    if (!gate.ok) return reply.status(429).header("retry-after", String(gate.retryAfterSec)).send({ error: { code: gate.code, message: gate.message }, retryAfterSec: gate.retryAfterSec, received: u.received });
    u.chunks.push(chunk); u.received += chunk.length;
    if (u.received < u.total) return { complete: false, received: u.received };
    uploads.delete(key);
    const data = Buffer.concat(u.chunks);
    if (q.sha && sha256Hex(data) !== q.sha) throw badRequest("The checksum does not match the bytes received");
    try {
      const r = await database.withOrg(dev.orgId, async (tx) => {
        const out = await storeSyncFile(app, tx, policyCheck.d, policyCheck.policy, { path: q.path, data, hireId: policyCheck.d.hireId });
        await recordTrail(app, tx, policyCheck.d, { kind: "tool.result", actor: "system", summary: `Copied ${q.path} to the server workspace (${data.length} bytes)`, data: { deviceId: id, path: q.path, sha256: out.sha256, size: out.size } });
        return out;
      });
      uploadDone(id, q.path);
      req.audit = { orgId: dev.orgId, targetType: "device", targetId: id };
      return { complete: true, ...r };
    } catch (e) {
      uploadDone(id, q.path);
      if (e instanceof SyncRejected) { await database.withOrg(dev.orgId, (tx) => tx.insert(syncJobs).values({ orgId: dev.orgId, deviceId: id, kind: "upload", status: "blocked", path: q.path, bytes: data.length, error: e.message })); return reply.status(422).send({ error: { code: e.code, message: e.message } }); }
      throw e;
    }
  });

  // ---------------------------------------------------------------- runtime bridge
  app.post("/internal/devices/exec", { config: { internal: true }, bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    const h = req.headers[INTERNAL_TOKEN_HEADER];
    if (!safeEqual(Array.isArray(h) ? h[0] : h, config.KZ_INTERNAL_TOKEN)) throw unauthorized("Invalid internal token");
    const b = parse(z.object({ orgId: Uuid, hireId: Uuid, runId: Uuid.nullable().default(null), tool: z.enum(DESKTOP_TOOLS), args: z.record(z.string(), z.unknown()).default({}), deviceId: Uuid.optional() }), req.body);
    const r = await agentExec(app, { orgId: b.orgId, hireId: b.hireId, runId: b.runId, tool: b.tool as DesktopTool, args: b.args, deviceId: b.deviceId });
    return reply.send(r);
  });
}

export { desktopPolicy, readSync, notifyOwner };
