import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { permissionsFor, Uuid, type Role } from "@kazini/shared";
import { invitations, memberships, orgs, sessions, users } from "../db/schema.js";
import {
  clearSessionCookies, createSession, CSRF_COOKIE, destroySessionByToken, hashPassword, SESSION_COOKIE, setCsrfCookie,
  setSessionCookies, userOrgs, verifyPassword,
} from "../lib/auth.js";
import { randomToken, safeEqual, sha256 } from "../lib/crypto.js";
import { AppError, notFound, parse, unauthorized } from "../lib/errors.js";
import { orgOut } from "../lib/serialize.js";
import { writeAudit } from "../lib/audit.js";
import { emailDomain } from "../lib/sso/config.js";
import type { AuthContext } from "../lib/context.js";

const LoginBody = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(512),
  orgId: Uuid.optional(),
});
export const PasswordPolicy = z.string().min(12, "Password must be at least 12 characters").max(512);

/** /v1/auth/me payload. */
export async function mePayload(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply, auth: AuthContext) {
  const { database, config } = app.kz;
  const orgsList = await userOrgs(database, auth.userId);
  let currentOrg = null;
  if (auth.orgId) {
    currentOrg = await database.withOrg(auth.orgId, async (tx) => {
      const [o] = await tx.select().from(orgs).where(eq(orgs.id, auth.orgId!)).limit(1);
      return o ? orgOut(o) : null;
    });
  }
  // Return the CSRF token from the cookie if it matches this session, otherwise rotate it.
  let csrf = req.cookies[CSRF_COOKIE];
  if (!csrf || !safeEqual(sha256(csrf), auth.csrfHash)) {
    csrf = randomToken(32);
    await database.db.update(sessions).set({ csrfHash: sha256(csrf) }).where(eq(sessions.id, auth.sessionId));
    setCsrfCookie(reply, config, csrf);
  }
  const [u] = await database.db.select({ mfa: users.mfaSecret }).from(users).where(eq(users.id, auth.userId)).limit(1);
  return {
    user: { id: auth.userId, email: auth.email, name: auth.name, platformAdmin: auth.platformAdmin, mfaEnabled: Boolean(u?.mfa) },
    memberships: orgsList.map((m) => ({ orgId: m.orgId, name: m.name, slug: m.slug, kind: m.kind, role: m.role })),
    currentOrg,
    role: auth.role,
    permissions: auth.role ? permissionsFor(auth.role) : [],
    csrfToken: csrf,
  };
}

/** Orgs that switched off local passwords for this email's domain. */
export async function ssoOnlyOrgsForEmail(app: FastifyInstance, email: string): Promise<string[]> {
  const domain = emailDomain(email);
  if (!domain) return [];
  const rows = await app.kz.database.db.execute<{ org_id: string }>(sql`select org_id from kz_sso_only_orgs_for_domain(${domain})`);
  return rows.map((r) => r.org_id);
}

/**
 * Whether a password sign-in may proceed. When the email's domain is SSO-only in some org (or
 * LOCAL_LOGIN_ENABLED=0), only users who are owner/admin of such an org get in (break-glass).
 */
export async function localLoginGate(app: FastifyInstance, userId: string, email: string): Promise<{ allowed: boolean; breakGlassOrg?: string }> {
  const enforced = await ssoOnlyOrgsForEmail(app, email);
  if (enforced.length === 0 && app.kz.config.LOCAL_LOGIN_ENABLED) return { allowed: true };
  const mine = await userOrgs(app.kz.database, userId);
  const scope = enforced.length ? mine.filter((m) => enforced.includes(m.orgId)) : mine;
  const admin = scope.find((m) => m.role === "owner" || m.role === "admin");
  return admin ? { allowed: true, breakGlassOrg: admin.orgId } : { allowed: false };
}

export async function startSession(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply, userId: string, preferredOrg?: string) {
  const { database, config } = app.kz;
  await destroySessionByToken(database, req.cookies[SESSION_COOKIE]); // rotate
  const list = await userOrgs(database, userId);
  const org = (preferredOrg && list.find((o) => o.orgId === preferredOrg)) || list[0];
  const s = await createSession(database, config, { userId, orgId: org?.orgId ?? null, ip: req.ip, userAgent: req.headers["user-agent"] });
  setSessionCookies(reply, config, s.token, s.csrf);
  const [u] = await database.db.select().from(users).where(eq(users.id, userId)).limit(1);
  const auth: AuthContext = {
    sessionId: s.sessionId, userId, email: u!.email, name: u!.name, platformAdmin: u!.platformAdmin,
    orgId: org?.orgId ?? null, role: (org?.role as Role) ?? null, csrfHash: sha256(s.csrf),
  };
  req.cookies[CSRF_COOKIE] = s.csrf;
  req.audit = { orgId: auth.orgId, userId, targetType: "session", targetId: s.sessionId };
  return auth;
}

export async function authRoutes(app: FastifyInstance) {
  const { database, config } = app.kz;

  app.post("/v1/auth/login", {
    config: {
      public: true, csrf: false, action: "auth.login",
      rateLimit: {
        max: config.LOGIN_RATE_LIMIT_MAX, timeWindow: "1 minute", hook: "preHandler",
        keyGenerator: (req: FastifyRequest) => {
          const email = typeof (req.body as { email?: unknown })?.email === "string" ? (req.body as { email: string }).email.trim().toLowerCase() : "";
          return `login:${req.ip}:${sha256(email).slice(0, 16)}`;
        },
      },
    },
  }, async (req, reply) => {
    const body = parse(LoginBody, req.body);
    const [u] = await database.db.select().from(users).where(sql`lower(${users.email}) = ${body.email}`).limit(1);
    const ok = await verifyPassword(u && !u.disabled ? u.passwordHash : null, body.password);
    if (!u || !ok || u.disabled) {
      await writeAudit(database.db, { orgId: null, action: "auth.login_failed", targetType: "user", ip: req.ip, data: { method: "password", emailSha256: sha256(body.email) } })
        .catch((err) => req.log.error({ err }, "audit failed"));
      throw new AppError(401, "invalid_credentials", "Invalid email or password");
    }
    // SSO-only orgs (and LOCAL_LOGIN_ENABLED=0): only owners/admins keep a break-glass password login.
    const gate = await localLoginGate(app, u.id, body.email);
    if (!gate.allowed) {
      await writeAudit(database.db, { orgId: null, action: "auth.login_failed", targetType: "user", targetId: u.id, ip: req.ip, data: { method: "password", reason: "sso_required" } })
        .catch((err) => req.log.error({ err }, "audit failed"));
      throw new AppError(403, "sso_required", "Your organisation signs in with single sign-on. Use your company account.");
    }
    const auth = await startSession(app, req, reply, u.id, gate.breakGlassOrg ?? body.orgId);
    if (gate.breakGlassOrg) {
      await database.withOrg(gate.breakGlassOrg, (tx) => writeAudit(tx, { orgId: gate.breakGlassOrg!, actorUserId: u.id, action: "auth.break_glass_login", targetType: "session", targetId: auth.sessionId, ip: req.ip }));
    }
    req.audit = { ...(req.audit ?? {}), data: { method: "password", ...(gate.breakGlassOrg ? { breakGlass: true } : {}) } };
    return mePayload(app, req, reply, auth);
  });

  app.post("/v1/auth/logout", { config: { permission: "authenticated", action: "auth.logout" } }, async (req, reply) => {
    await destroySessionByToken(database, req.cookies[SESSION_COOKIE]);
    clearSessionCookies(reply, config);
    req.audit = { targetType: "session", targetId: req.auth!.sessionId };
    return { ok: true };
  });

  app.get("/v1/auth/me", { config: { permission: "authenticated" } }, async (req, reply) => mePayload(app, req, reply, req.auth!));

  app.post("/v1/auth/switch-org", { config: { permission: "authenticated", action: "auth.switch_org" } }, async (req, reply) => {
    const { orgId } = parse(z.object({ orgId: Uuid }), req.body);
    const list = await userOrgs(database, req.auth!.userId);
    const m = list.find((o) => o.orgId === orgId);
    if (!m) throw notFound("Organisation");
    await database.db.update(sessions).set({ orgId }).where(eq(sessions.id, req.auth!.sessionId));
    const auth = { ...req.auth!, orgId, role: m.role };
    req.auth = auth;
    req.audit = { orgId, targetType: "org", targetId: orgId };
    return mePayload(app, req, reply, auth);
  });

  // Invitation acceptance (addition to §6: invitations need a way to be redeemed).
  app.post("/v1/auth/accept-invitation", {
    config: { public: true, csrf: false, action: "auth.accept_invitation", rateLimit: { max: 10, timeWindow: "1 minute" } },
  }, async (req, reply) => {
    const body = parse(z.object({ token: z.string().min(20).max(200), name: z.string().trim().min(1).max(120).optional(), password: z.string().max(512).optional() }), req.body);
    const [inv] = await database.db.execute<{ id: string; org_id: string; email: string; role: Role; expires_at: string; accepted_at: string | null }>(
      sql`select * from kz_invitation_by_token(${sha256(body.token)})`);
    if (!inv || inv.accepted_at || new Date(inv.expires_at).getTime() <= Date.now()) throw new AppError(400, "invalid_invitation", "Invitation is invalid or has expired");
    let [u] = await database.db.select().from(users).where(sql`lower(${users.email}) = lower(${inv.email})`).limit(1);
    if (u) {
      // Existing account: prove ownership with its password (or be signed in as that user).
      const signedInAsUser = req.auth?.userId === u.id;
      if (!signedInAsUser && !(body.password && (await verifyPassword(u.passwordHash, body.password)))) throw unauthorized("Sign in or provide the account password to accept");
    } else {
      if ((await ssoOnlyOrgsForEmail(app, inv.email)).length > 0 || !config.LOCAL_LOGIN_ENABLED) {
        throw new AppError(403, "sso_required", "This organisation signs in with single sign-on. Sign in with your company account to accept the invitation.");
      }
      const pw = parse(PasswordPolicy, body.password, "password");
      [u] = await database.db.insert(users).values({ email: inv.email.toLowerCase(), name: body.name ?? inv.email.split("@")[0]!, passwordHash: await hashPassword(pw) }).returning();
    }
    await database.withOrg(inv.org_id, async (tx) => {
      await tx.insert(memberships).values({ orgId: inv.org_id, userId: u!.id, role: inv.role }).onConflictDoNothing();
      await tx.update(invitations).set({ acceptedAt: new Date() }).where(and(eq(invitations.orgId, inv.org_id), eq(invitations.id, inv.id), isNull(invitations.acceptedAt)));
    });
    const auth = await startSession(app, req, reply, u!.id, inv.org_id);
    return mePayload(app, req, reply, auth);
  });
}
