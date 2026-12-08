import argon2 from "argon2";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { can, Role, type Permission } from "@kazini/shared";
import { memberships, sessions, users } from "../db/schema.js";
import type { Database } from "../db/client.js";
import type { AppConfig } from "../config.js";
import type { AuthContext, OrgAuth } from "./context.js";
import { AppError, forbidden, unauthorized } from "./errors.js";
import { randomToken, safeEqual, sha256 } from "./crypto.js";

export const SESSION_COOKIE = "kz_session";
export const CSRF_COOKIE = "kz_csrf";
export const CSRF_HEADER = "x-kz-csrf";

// OWASP-recommended argon2id parameters (m=19 MiB, t=2, p=1) are the floor; we use a bit more.
const ARGON_OPTS = { type: argon2.argon2id, memoryCost: 19_456 * 2, timeCost: 2, parallelism: 1 } as const;
export const hashPassword = (pw: string) => argon2.hash(pw, ARGON_OPTS);
let dummyHash: Promise<string> | null = null;
/** Verify a password; always performs one argon2 verification so timing does not reveal unknown emails. */
export async function verifyPassword(hash: string | null | undefined, pw: string): Promise<boolean> {
  if (!hash) {
    dummyHash ??= argon2.hash("kazini-dummy-password", ARGON_OPTS);
    await argon2.verify(await dummyHash, pw).catch(() => false);
    return false;
  }
  try { return await argon2.verify(hash, pw); } catch { return false; }
}

export interface UserOrg { orgId: string; name: string; slug: string; kind: "internal" | "external"; role: Role }
export async function userOrgs(database: Database, userId: string): Promise<UserOrg[]> {
  const rows = await database.db.execute<{ org_id: string; name: string; slug: string; kind: "internal" | "external"; role: Role }>(
    sql`select org_id, name, slug, kind, role from kz_user_orgs(${userId}::uuid)`,
  );
  return rows.map((r) => ({ orgId: r.org_id, name: r.name, slug: r.slug, kind: r.kind, role: r.role }));
}

export async function membershipRole(database: Database, orgId: string, userId: string): Promise<Role | null> {
  return database.withOrg(orgId, async (tx) => {
    const [m] = await tx.select({ role: memberships.role }).from(memberships)
      .where(and(eq(memberships.orgId, orgId), eq(memberships.userId, userId))).limit(1);
    return m ? (m.role as Role) : null;
  });
}

function cookieOpts(config: AppConfig, httpOnly: boolean, maxAgeSec: number) {
  return { path: "/", httpOnly, sameSite: "lax" as const, secure: config.isProd, maxAge: maxAgeSec };
}

export function setSessionCookies(reply: FastifyReply, config: AppConfig, token: string, csrf: string) {
  const maxAge = Math.floor(config.SESSION_ABSOLUTE_DAYS * 86400);
  reply.setCookie(SESSION_COOKIE, token, cookieOpts(config, true, maxAge));
  reply.setCookie(CSRF_COOKIE, csrf, cookieOpts(config, false, maxAge));
}
export function setCsrfCookie(reply: FastifyReply, config: AppConfig, csrf: string) {
  reply.setCookie(CSRF_COOKIE, csrf, cookieOpts(config, false, Math.floor(config.SESSION_ABSOLUTE_DAYS * 86400)));
}
export function clearSessionCookies(reply: FastifyReply, config: AppConfig) {
  reply.clearCookie(SESSION_COOKIE, { path: "/", secure: config.isProd, sameSite: "lax", httpOnly: true });
  reply.clearCookie(CSRF_COOKIE, { path: "/", secure: config.isProd, sameSite: "lax" });
}

/** Create a fresh session (rotation: callers delete any previous session first). */
export async function createSession(
  database: Database, config: AppConfig,
  p: { userId: string; orgId: string | null; ip?: string; userAgent?: string },
): Promise<{ token: string; csrf: string; sessionId: string }> {
  const token = randomToken(32);
  const csrf = randomToken(32);
  const expiresAt = new Date(Date.now() + config.SESSION_ABSOLUTE_DAYS * 86400_000);
  const [row] = await database.db.insert(sessions).values({
    userId: p.userId, tokenHash: sha256(token), orgId: p.orgId, csrfHash: sha256(csrf), expiresAt,
    ip: p.ip?.slice(0, 64) ?? null, userAgent: p.userAgent?.slice(0, 400) ?? null,
  }).returning({ id: sessions.id });
  return { token, csrf, sessionId: row!.id };
}

export async function destroySessionByToken(database: Database, token: string | undefined) {
  if (!token) return;
  await database.db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)));
}

/** Resolve the session cookie into an auth context (or null). Enforces idle and absolute expiry. */
export async function resolveSession(database: Database, config: AppConfig, token: string | undefined): Promise<AuthContext | null> {
  if (!token || token.length > 200) return null;
  const [row] = await database.db
    .select({
      id: sessions.id, userId: sessions.userId, orgId: sessions.orgId, csrfHash: sessions.csrfHash,
      expiresAt: sessions.expiresAt, lastSeenAt: sessions.lastSeenAt,
      email: users.email, name: users.name, platformAdmin: users.platformAdmin, disabled: users.disabled,
    })
    .from(sessions).innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.tokenHash, sha256(token))).limit(1);
  if (!row) return null;
  const now = Date.now();
  const idleMs = config.SESSION_IDLE_HOURS * 3600_000;
  if (row.disabled || row.expiresAt.getTime() <= now || row.lastSeenAt.getTime() + idleMs <= now) {
    await database.db.delete(sessions).where(eq(sessions.id, row.id));
    return null;
  }
  if (now - row.lastSeenAt.getTime() > 60_000) {
    await database.db.update(sessions).set({ lastSeenAt: new Date(now) }).where(eq(sessions.id, row.id));
  }
  let role: Role | null = null;
  if (row.orgId) role = await membershipRole(database, row.orgId, row.userId);
  return {
    sessionId: row.id, userId: row.userId, email: row.email, name: row.name, platformAdmin: row.platformAdmin,
    orgId: role ? row.orgId : null, role, csrfHash: row.csrfHash,
  };
}

/** Narrow request.auth to an org-bound context or throw. */
export function requireOrg(req: FastifyRequest): OrgAuth {
  const a = req.auth;
  if (!a) throw unauthorized();
  if (!a.orgId || !a.role) throw new AppError(403, "no_org", "Select an organisation you are a member of");
  return a as OrgAuth;
}

export function hasPermission(role: Role | null, p: Permission): boolean {
  return role !== null && can(role, p);
}

/**
 * Global /v1 guard (onRequest): authentication, CSRF double-submit, platform-admin and RBAC checks
 * driven by each route's config. Routes without an explicit `permission` or `public` are rejected
 * at registration time (see app.ts onRoute).
 */
export function registerAuthGuard(app: FastifyInstance) {
  app.addHook("onRequest", async (req) => {
    req.auth = null;
    req.audit = null;
    const cfg = req.routeOptions.config;
    const url = req.routeOptions.url ?? "";
    if (!url.startsWith("/v1/")) return;
    const { database, config } = app.kz;

    const token = req.cookies[SESSION_COOKIE];
    if (cfg.public) {
      // Public routes may still see who is calling (e.g. logout of an expired session).
      if (token) req.auth = await resolveSession(database, config, token);
      return;
    }
    const auth = await resolveSession(database, config, token);
    if (!auth) throw unauthorized();
    req.auth = auth;

    const mutating = !["GET", "HEAD", "OPTIONS"].includes(req.method);
    if (mutating && cfg.csrf !== false) {
      const header = req.headers[CSRF_HEADER];
      const headerVal = Array.isArray(header) ? header[0] : header;
      const cookieVal = req.cookies[CSRF_COOKIE];
      if (!headerVal || !cookieVal || !safeEqual(headerVal, cookieVal) || !safeEqual(sha256(headerVal), auth.csrfHash)) {
        throw new AppError(403, "csrf_failed", "Missing or invalid CSRF token");
      }
    }
    if (cfg.platformAdmin && !auth.platformAdmin) throw forbidden("Platform administrator only");
    const perm = cfg.permission;
    if (perm && perm !== "authenticated") {
      if (!auth.orgId || !auth.role) throw new AppError(403, "no_org", "Select an organisation you are a member of");
      if (!can(auth.role, perm)) throw forbidden();
    }
  });
}
