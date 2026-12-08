/**
 * Enterprise sign-in (ARCHITECTURE §16): provider list, home realm discovery, OIDC / Entra ID
 * code flow, SAML 2.0 SP (metadata + ACS), LDAP / AD direct bind, and the admin SSO view.
 * Every sign-in path is rate limited and every success, failure and role change is audited.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { sha256 } from "../lib/crypto.js";
import { AppError, notFound, parse } from "../lib/errors.js";
import { writeAudit } from "../lib/audit.js";
import { requireOrg } from "../lib/auth.js";
import { emailDomain, providerForEmail, type LdapProvider, type OidcLikeProvider, type Provider, type SamlProvider } from "../lib/sso/config.js";
import { oidcCallback, oidcStart, SsoRejected, type OidcStartState } from "../lib/sso/oidc.js";
import { DbSamlCache, purgeSsoState, samlFor, samlMetadata, samlValidate, spEntityId } from "../lib/sso/saml.js";
import { defaultLdapClientFactory, LdapAuthError, ldapAuthenticate, type LdapClientFactory } from "../lib/sso/ldap.js";
import { provisionExternalUser, type ExternalIdentity } from "../lib/sso/provision.js";
import { mePayload, ssoOnlyOrgsForEmail, startSession } from "./auth.js";
import { orgs } from "../db/schema.js";
import { eq } from "drizzle-orm";

const STATE_COOKIE = "kz_sso";
const isRedirect = (p: Provider) => p.type !== "ldap";

/** Only same-site relative paths are followed after sign-in. */
export function safeNext(n: unknown): string {
  return typeof n === "string" && n.startsWith("/") && !n.startsWith("//") && !n.startsWith("/\\") && !n.startsWith("/login") && n.length < 512 ? n : "/";
}

export const publicProvider = (p: Provider) => ({
  id: p.id, type: p.type, label: p.label, kind: isRedirect(p) ? ("redirect" as const) : ("password" as const),
  ...(isRedirect(p) ? { startUrl: `/api/v1/auth/sso/${p.id}/start` } : {}),
});

export interface SsoRouteOptions { ldapClientFactory?: LdapClientFactory }

export async function ssoRoutes(app: FastifyInstance, opts: SsoRouteOptions = {}) {
  const { database, config } = app.kz;
  const providers = config.ssoProviders;
  const byId = (id: string) => providers.find((p) => p.id === id) ?? null;
  const ldapFactory = opts.ldapClientFactory ?? defaultLdapClientFactory;
  const ipLimit = { max: config.SSO_RATE_LIMIT_MAX, timeWindow: "1 minute", keyGenerator: (req: FastifyRequest) => `sso:${req.ip}` };
  const webLogin = (reason: string) => `${config.WEB_ORIGIN}/login?error=sso_failed&reason=${encodeURIComponent(reason)}`;

  async function auditFailure(req: FastifyRequest, p: Provider | null, reason: string, extra: Record<string, unknown> = {}) {
    req.log.warn({ provider: p?.id, reason }, "sign-in failed");
    await writeAudit(database.db, { orgId: null, action: "auth.login_failed", targetType: "provider", targetId: p?.id ?? null, ip: req.ip, data: { method: p?.type ?? "sso", reason, ...extra } })
      .catch((err) => req.log.error({ err }, "audit failed"));
  }

  /** Shared tail of every external sign-in: provision, session, audit. */
  async function finish(req: FastifyRequest, reply: FastifyReply, p: Provider, ident: ExternalIdentity) {
    const r = await provisionExternalUser(database, p, ident, { ip: req.ip });
    const auth = await startSession(app, req, reply, r.userId, r.orgId ?? undefined);
    if (auth.orgId) {
      await database.withOrg(auth.orgId, (tx) => writeAudit(tx, {
        orgId: auth.orgId, actorUserId: r.userId, action: "auth.sso_login", targetType: "session", targetId: auth.sessionId, ip: req.ip,
        data: { provider: p.id, method: p.type, newUser: r.created, groups: ident.groups.length, ...(r.roleChanged ? { roleChanged: r.roleChanged } : {}) },
      }));
    }
    req.audit = { skip: true };
    return auth;
  }

  // ---- Public provider list (drives the sign-in page buttons) ----
  app.get("/v1/auth/providers", { config: { public: true } }, async () => ({
    providers: providers.map(publicProvider),
    password: { enabled: config.LOCAL_LOGIN_ENABLED },
  }));

  // ---- Home realm discovery: email -> provider. Reveals only the provider for that one domain. ----
  app.post("/v1/auth/discover", { config: { public: true, csrf: false, action: "auth.discover", rateLimit: ipLimit } }, async (req) => {
    const { email } = parse(z.object({ email: z.string().trim().toLowerCase().email().max(254) }), req.body);
    req.audit = { skip: true };
    const p = providerForEmail(providers, email);
    const ssoOnly = (await ssoOnlyOrgsForEmail(app, email)).length > 0;
    return {
      domain: emailDomain(email),
      provider: p ? publicProvider(p) : null,
      // Password form offered for this domain? (Break-glass admins can still use /login?local=1.)
      password: config.LOCAL_LOGIN_ENABLED && !ssoOnly,
      ssoOnly,
    };
  });

  // ---- OIDC / Entra / SAML start ----
  async function start(req: FastifyRequest, reply: FastifyReply, id: string) {
    const p = byId(id);
    if (!p || !isRedirect(p)) throw notFound("Sign-in provider");
    const q = parse(z.object({ next: z.string().max(512).optional(), login_hint: z.string().email().max(254).optional() }), req.query, "query");
    const next = safeNext(q.next);
    try {
      if (p.type === "saml") {
        const cache = new DbSamlCache(database, p.id);
        void purgeSsoState(database).catch(() => {});
        const url = await samlFor(p as Provider & SamlProvider, cache).getAuthorizeUrlAsync(next, undefined, {});
        return reply.redirect(url);
      }
      const { url, state } = await oidcStart(p as Provider & OidcLikeProvider, next, { allowInsecure: config.OIDC_ALLOW_INSECURE, loginHint: q.login_hint });
      reply.setCookie(STATE_COOKIE, JSON.stringify(state), { path: "/", httpOnly: true, sameSite: "lax", secure: config.isProd, maxAge: 600, signed: true });
      return reply.redirect(url);
    } catch (err) {
      req.log.error({ err, provider: p.id }, "sso start failed");
      await auditFailure(req, p, "idp_unreachable");
      return reply.redirect(webLogin("idp_unreachable"));
    }
  }
  app.get("/v1/auth/sso/:id/start", { config: { public: true, rateLimit: ipLimit } }, async (req, reply) => start(req, reply, (req.params as { id: string }).id));

  // ---- OIDC / Entra callback ----
  async function callback(req: FastifyRequest, reply: FastifyReply, id: string) {
    const p = byId(id);
    if (!p || (p.type !== "oidc" && p.type !== "entra")) throw notFound("Sign-in provider");
    const raw = req.cookies[STATE_COOKIE];
    reply.clearCookie(STATE_COOKIE, { path: "/" });
    const unsigned = raw ? req.unsignCookie(raw) : null;
    let st: OidcStartState | null = null;
    try { st = unsigned?.valid && unsigned.value ? JSON.parse(unsigned.value) : null; } catch { st = null; }
    const fail = async (reason: string) => { await auditFailure(req, p, reason); return reply.redirect(webLogin(reason)); };
    if (!st || st.provider !== p.id || Date.now() - st.at > 600_000) return fail("missing_state");
    const q = req.query as Record<string, string | undefined>;
    if (q.error) return fail(`idp_${String(q.error).slice(0, 40).replace(/[^a-z_]/gi, "")}`);
    try {
      const current = new URL(req.url, p.urls.callback);
      const callbackUrl = new URL(p.urls.callback);
      callbackUrl.search = current.search; // the IdP redirected to the registered URL (maybe via the web proxy)
      const ident = await oidcCallback(p as Provider & OidcLikeProvider, callbackUrl, st, { allowInsecure: config.OIDC_ALLOW_INSECURE });
      await finish(req, reply, p, ident);
      return reply.redirect(`${config.WEB_ORIGIN}${safeNext(st.next)}`);
    } catch (e) {
      if (e instanceof SsoRejected) return fail(e.reason);
      req.log.error({ err: e }, "oidc callback error");
      return fail("internal");
    }
  }
  app.get("/v1/auth/sso/:id/callback", { config: { public: true, rateLimit: ipLimit } }, async (req, reply) => callback(req, reply, (req.params as { id: string }).id));
  // Legacy single-provider URLs (OIDC_* env), so existing IdP registrations keep working.
  const legacy = () => providers.find((p) => p.id === "oidc")?.id ?? providers.find((p) => p.type === "oidc" || p.type === "entra")?.id ?? "oidc";
  app.get("/v1/auth/oidc/start", { config: { public: true, rateLimit: ipLimit } }, async (req, reply) => start(req, reply, legacy()));
  app.get("/v1/auth/oidc/callback", { config: { public: true, rateLimit: ipLimit } }, async (req, reply) => callback(req, reply, legacy()));

  // ---- SAML SP metadata + Assertion Consumer Service ----
  app.get("/v1/auth/saml/:id/metadata", { config: { public: true, rateLimit: ipLimit } }, async (req, reply) => {
    const p = byId((req.params as { id: string }).id);
    if (!p || p.type !== "saml") throw notFound("SAML provider");
    reply.header("content-type", "application/samlmetadata+xml; charset=utf-8");
    return samlMetadata(p as Provider & SamlProvider, new DbSamlCache(database, p.id));
  });

  app.post("/v1/auth/saml/:id/acs", { config: { public: true, csrf: false, action: "auth.saml_acs", rateLimit: ipLimit } }, async (req, reply) => {
    const p = byId((req.params as { id: string }).id);
    if (!p || p.type !== "saml") throw notFound("SAML provider");
    const body = (req.body ?? {}) as Record<string, unknown>;
    req.audit = { skip: true };
    const fail = async (reason: string, extra: Record<string, unknown> = {}) => { await auditFailure(req, p, reason, extra); return reply.redirect(webLogin(reason), 303); };
    if (typeof body.SAMLResponse !== "string" || body.SAMLResponse.length > 400_000) return fail("missing_response");
    let ident;
    try {
      ident = await samlValidate(p as Provider & SamlProvider, new DbSamlCache(database, p.id), body.SAMLResponse);
    } catch (e) {
      return fail("invalid_assertion", { detail: String((e as Error).message ?? "").slice(0, 160) });
    }
    if (!ident.email) return fail("no_email");
    if (p.domains.length && !p.domains.includes(emailDomain(ident.email) ?? "")) return fail("email_domain_not_allowed");
    try {
      await finish(req, reply, p, { subject: ident.subject, email: ident.email, name: ident.name, groups: ident.groups });
    } catch (e) {
      if (e instanceof SsoRejected) return fail(e.reason);
      throw e;
    }
    return reply.redirect(`${config.WEB_ORIGIN}${safeNext(body.RelayState)}`, 303);
  });

  // ---- LDAP / Active Directory direct bind ----
  app.post("/v1/auth/ldap/:id/login", {
    config: {
      public: true, csrf: false, action: "auth.ldap_login",
      rateLimit: {
        max: config.LOGIN_RATE_LIMIT_MAX, timeWindow: "1 minute", hook: "preHandler",
        keyGenerator: (req: FastifyRequest) => {
          const u = (req.body as { username?: unknown })?.username;
          return `ldap:${req.ip}:${sha256(typeof u === "string" ? u.trim().toLowerCase() : "").slice(0, 16)}`;
        },
      },
    },
  }, async (req, reply) => {
    const p = byId((req.params as { id: string }).id);
    if (!p || p.type !== "ldap") throw notFound("Directory");
    const body = parse(z.object({ username: z.string().trim().min(1).max(254), password: z.string().min(1).max(512) }), req.body);
    let ident;
    try {
      ident = await ldapAuthenticate(p as Provider & LdapProvider, body.username, body.password, ldapFactory);
    } catch (e) {
      const reason = e instanceof LdapAuthError ? e.reason : "directory_unavailable";
      await auditFailure(req, p, reason, { usernameSha256: sha256(body.username.toLowerCase()) });
      if (reason === "directory_unavailable") throw new AppError(503, "directory_unavailable", "The directory can't be reached right now. Try again shortly.");
      throw new AppError(401, "invalid_credentials", "Invalid username or password");
    }
    if (p.domains.length && !p.domains.includes(emailDomain(ident.email) ?? "")) {
      await auditFailure(req, p, "email_domain_not_allowed");
      throw new AppError(401, "invalid_credentials", "Invalid username or password");
    }
    try {
      const auth = await finish(req, reply, p, ident);
      return mePayload(app, req, reply, auth);
    } catch (e) {
      if (e instanceof SsoRejected) {
        await auditFailure(req, p, e.reason);
        throw new AppError(403, e.reason, e.reason === "not_invited" ? "Your directory account isn't set up for Kazini yet. Ask an admin to invite you." : "Sign-in was refused.");
      }
      throw e;
    }
  });

  // ---- Admin view: configured providers, domain and group mappings (read-only; env is the source) ----
  app.get("/v1/auth/sso/config", { config: { permission: "org.manage" } }, async (req) => {
    const a = requireOrg(req);
    const [org] = await database.withOrg(a.orgId, (tx) => tx.select().from(orgs).where(eq(orgs.id, a.orgId)).limit(1));
    const auth = ((org?.settings ?? {}) as { auth?: { ssoOnly?: boolean } }).auth ?? {};
    return {
      callbackBase: config.SSO_CALLBACK_BASE_URL || `${config.WEB_ORIGIN}/api`,
      localLoginEnabled: config.LOCAL_LOGIN_ENABLED,
      ssoOnly: Boolean(auth.ssoOnly),
      orgDomains: orgDomains(providers, org?.slug ?? ""),
      providers: providers.map((p) => ({
        ...publicProvider(p),
        domains: p.domains, org: p.org ?? null, appliesToThisOrg: p.org === org?.slug, jit: p.jitEnabled,
        defaultRole: p.defaultRole, syncRoles: p.syncRoles, roleMapping: p.roleMapping,
        testUrl: isRedirect(p) ? `/api/v1/auth/sso/${p.id}/start?next=${encodeURIComponent("/settings?tab=sso")}` : `/login?provider=${p.id}`,
        details: providerDetails(p),
      })),
    };
  });
}

/** Domains of the providers bound to an org (what SSO-only enforcement covers). */
export function orgDomains(providers: Provider[], slug: string): string[] {
  return [...new Set(providers.filter((p) => p.org === slug).flatMap((p) => p.domains))].sort();
}

/** Non-secret, display-only configuration. */
function providerDetails(p: Provider): Record<string, unknown> {
  switch (p.type) {
    case "oidc": return { issuer: p.issuer, clientId: p.clientId, redirectUri: p.urls.callback, scopes: p.scopes, groupsClaim: p.groupsClaim, clientSecret: p.secret ? "set" : "none (public client)" };
    case "entra": return { tenantId: p.tenantId, authority: p.authority, clientId: p.clientId, redirectUri: p.urls.callback, allowedTenants: p.allowedTenants, groupsClaim: p.groupsClaim, clientSecret: p.secret ? "set" : "none (public client)" };
    case "saml": return { entryPoint: p.entryPoint, idpIssuer: p.idpIssuer ?? null, spEntityId: spEntityId(p as Provider & SamlProvider), acsUrl: p.urls.callback, metadataUrl: p.urls.metadata, signedAssertions: "required", idpCertificates: p.idpCerts?.length ?? 0, signsRequests: Boolean(p.spPrivateKey) };
    case "ldap": return { url: p.url, baseDn: p.baseDn, bindDn: p.bindDn ?? "anonymous search", lookup: "sAMAccountName or userPrincipalName", groups: "memberOf", tls: p.url.startsWith("ldaps://") ? "LDAPS" : "INSECURE (dev only)" };
  }
}
