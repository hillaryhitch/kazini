/**
 * Sign-in provider registry (ARCHITECTURE §16). Providers come from the environment only:
 *  - `SSO_PROVIDERS`: JSON array of provider objects (or `SSO_PROVIDERS_FILE`: path to that JSON,
 *    e.g. a mounted secret).
 *  - Legacy single OIDC provider: `OIDC_ISSUER` + `OIDC_CLIENT_ID` (+ `OIDC_CLIENT_SECRET`,
 *    `OIDC_REDIRECT_URI`) still works and becomes provider id `oidc`.
 * Secrets can be given inline or, preferably, by naming another env var (`clientSecretEnv`,
 * `bindPasswordEnv`, `idpCertEnv`, ...), so the JSON itself carries no secret.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ROLES, type Role } from "@kazini/shared";

const RoleZ = z.enum(ROLES);
const Domain = z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, "domain like example.co.ke");

const Common = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,31}$/, "id: 2-32 chars, lowercase letters, digits, dashes"),
  label: z.string().min(1).max(60).optional(),
  /** Email domains routed to this provider (home realm discovery). Also restricts which emails it may assert. */
  domains: z.array(Domain).default([]),
  /** Slug of the Kazini org that people from this provider join (JIT provisioning target). */
  org: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/).optional(),
  /** Create users and memberships on first sign-in. Needs `org`. Default true when `org` is set. */
  jit: z.boolean().optional(),
  /** Role for new members when no group mapping matches. Never above admin by default config. */
  defaultRole: RoleZ.default("member"),
  /** IdP group (name, object id, DN or CN) -> Kazini role. Case-insensitive. */
  roleMapping: z.record(z.string(), RoleZ).default({}),
  /** Re-sync the membership role from groups on each sign-in (only when roleMapping is non-empty). */
  syncRoles: z.boolean().default(true),
});

const Secret = { clientSecret: z.string().min(1).optional(), clientSecretEnv: z.string().min(1).optional() };

export const OidcProviderZ = Common.extend({
  type: z.literal("oidc"),
  issuer: z.string().url(),
  clientId: z.string().min(1),
  ...Secret,
  redirectUri: z.string().url().optional(),
  scopes: z.string().default("openid email profile"),
  /** Claims that carry groups/roles (merged). */
  groupsClaim: z.union([z.string(), z.array(z.string())]).default("groups"),
});

export const EntraProviderZ = Common.extend({
  type: z.literal("entra"),
  /** Directory (tenant) id (GUID) of a single-tenant app registration. One provider per tenant. */
  tenantId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "tenantId must be the directory (tenant) GUID"),
  /** Login authority. Default https://login.microsoftonline.com (set for sovereign clouds). */
  authority: z.string().url().default("https://login.microsoftonline.com"),
  clientId: z.string().min(1),
  ...Secret,
  redirectUri: z.string().url().optional(),
  scopes: z.string().default("openid email profile"),
  /**
   * Tenant ids (`tid` claim) whose `email` / `preferred_username` claims Kazini trusts as the user's
   * email. Entra does not send `email_verified`; a sign-in from any other tenant is refused.
   * Defaults to [tenantId].
   */
  allowedTenants: z.array(z.string().min(3)).default([]),
  /** `groups` carries object ids (or names with cloud-only groups configured); `roles` carries app roles. */
  groupsClaim: z.union([z.string(), z.array(z.string())]).default(["groups", "roles"]),
});

export const SamlProviderZ = Common.extend({
  type: z.literal("saml"),
  /** IdP SSO URL (HTTP-Redirect binding), e.g. https://adfs.example.com/adfs/ls/ */
  entryPoint: z.string().url(),
  /** IdP signing certificate(s): PEM or base64 body. Or name an env var with idpCertEnv. */
  idpCert: z.union([z.string(), z.array(z.string())]).optional(),
  idpCertEnv: z.string().optional(),
  /** Expected Issuer of responses (IdP entity id). Strongly recommended. */
  idpIssuer: z.string().optional(),
  /** SP entity id. Default: the SP metadata URL. */
  spEntityId: z.string().optional(),
  /** Optional SP key/cert to sign AuthnRequests (PEM in the named env vars). */
  spPrivateKeyEnv: z.string().optional(),
  spCertEnv: z.string().optional(),
  emailAttribute: z.union([z.string(), z.array(z.string())]).default([
    "email", "mail", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress", "urn:oid:0.9.2342.19200300.100.1.3",
  ]),
  nameAttribute: z.union([z.string(), z.array(z.string())]).default([
    "displayName", "name", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name", "http://schemas.microsoft.com/identity/claims/displayname",
  ]),
  groupsAttribute: z.union([z.string(), z.array(z.string())]).default([
    "groups", "memberOf", "http://schemas.microsoft.com/ws/2008/06/identity/claims/groups", "http://schemas.xmlsoap.org/claims/Group",
    "http://schemas.microsoft.com/ws/2008/06/identity/claims/role",
  ]),
  /** Trust the NameID as the email when it has the emailAddress format and no email attribute is sent. */
  nameIdIsEmail: z.boolean().default(true),
  clockSkewMs: z.number().int().min(0).max(600_000).default(60_000),
  maxAssertionAgeMs: z.number().int().min(60_000).max(86_400_000).default(600_000),
});

export const LdapProviderZ = Common.extend({
  type: z.literal("ldap"),
  /** ldaps://dc1.corp.example.com:636 (plain ldap:// only with LDAP_ALLOW_INSECURE=1, dev). */
  url: z.string().regex(/^ldaps?:\/\//),
  baseDn: z.string().min(3),
  /** Service account used to look the user up (optional: anonymous search if omitted). */
  bindDn: z.string().optional(),
  bindPassword: z.string().optional(),
  bindPasswordEnv: z.string().optional(),
  /** UPN suffix used when a bare username is typed and no email is known, e.g. corp.example.com */
  upnSuffix: z.string().optional(),
  /** PEM CA bundle for the directory's certificate, from the named env var. */
  tlsCaEnv: z.string().optional(),
  timeoutMs: z.number().int().min(500).max(30_000).default(5000),
});

export const ProviderZ = z.discriminatedUnion("type", [OidcProviderZ, EntraProviderZ, SamlProviderZ, LdapProviderZ]);
export type ProviderConfig = z.infer<typeof ProviderZ>;
export type OidcLikeProvider = z.infer<typeof OidcProviderZ> | z.infer<typeof EntraProviderZ>;
export type SamlProvider = z.infer<typeof SamlProviderZ>;
export type LdapProvider = z.infer<typeof LdapProviderZ>;

/** A resolved provider: config plus derived URLs and secrets read from the environment. */
export type Provider = ProviderConfig & {
  label: string;
  jitEnabled: boolean;
  /** Absolute URLs the IdP talks to (through the web origin's /api proxy by default). */
  urls: { start: string; callback: string; metadata?: string };
  secret?: string;
  idpCerts?: string[];
  spPrivateKey?: string;
  spCert?: string;
  tlsCa?: string;
  /** Entra: the issuer URL. */
  issuerUrl?: string;
};

export interface SsoEnv {
  SSO_PROVIDERS?: string;
  SSO_PROVIDERS_FILE?: string;
  SSO_CALLBACK_BASE_URL?: string;
  WEB_ORIGIN: string;
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  OIDC_REDIRECT_URI?: string;
  OIDC_DOMAINS?: string;
  OIDC_ORG?: string;
  LDAP_ALLOW_INSECURE?: boolean;
}

const DEFAULT_LABEL: Record<ProviderConfig["type"], string> = {
  oidc: "Single sign-on", entra: "Microsoft Entra ID", saml: "SAML single sign-on", ldap: "Active Directory",
};

/** Normalise a PEM or bare base64 certificate into PEM. */
export function toPem(cert: string, label = "CERTIFICATE"): string {
  const t = cert.trim();
  if (t.includes("-----BEGIN")) return t;
  const body = t.replace(/\s+/g, "").match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`;
}

/**
 * Parse and validate the provider registry. Throws with a readable message on bad config so a
 * misconfigured deployment fails at boot rather than at someone's first sign-in.
 */
export function loadProviders(env: SsoEnv, processEnv: Record<string, string | undefined> = process.env): Provider[] {
  let raw: unknown[] = [];
  const text = env.SSO_PROVIDERS_FILE ? readFileSync(env.SSO_PROVIDERS_FILE, "utf8") : env.SSO_PROVIDERS;
  if (text && text.trim()) {
    try { raw = JSON.parse(text); } catch (e) { throw new Error(`SSO_PROVIDERS is not valid JSON: ${(e as Error).message}`); }
    if (!Array.isArray(raw)) throw new Error("SSO_PROVIDERS must be a JSON array of provider objects");
  }
  if (env.OIDC_ISSUER && env.OIDC_CLIENT_ID) {
    raw.push({
      id: "oidc", type: "oidc", issuer: env.OIDC_ISSUER, clientId: env.OIDC_CLIENT_ID,
      ...(env.OIDC_CLIENT_SECRET ? { clientSecret: env.OIDC_CLIENT_SECRET } : {}),
      ...(env.OIDC_REDIRECT_URI ? { redirectUri: env.OIDC_REDIRECT_URI } : {}),
      domains: (env.OIDC_DOMAINS ?? "").split(",").map((d) => d.trim()).filter(Boolean),
      ...(env.OIDC_ORG ? { org: env.OIDC_ORG } : {}),
    });
  }
  const base = (env.SSO_CALLBACK_BASE_URL || `${env.WEB_ORIGIN.replace(/\/$/, "")}/api`).replace(/\/$/, "");
  const seen = new Set<string>();
  const domainOwner = new Map<string, string>();
  return raw.map((r, i) => {
    const parsed = ProviderZ.safeParse(r);
    if (!parsed.success) {
      throw new Error(`SSO provider #${i + 1}: ${parsed.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ")}`);
    }
    const p = parsed.data;
    if (seen.has(p.id)) throw new Error(`SSO provider id "${p.id}" is used twice`);
    seen.add(p.id);
    for (const d of p.domains) {
      if (domainOwner.has(d)) throw new Error(`Domain ${d} is mapped to both "${domainOwner.get(d)}" and "${p.id}"`);
      domainOwner.set(d, p.id);
    }
    const fromEnv = (name?: string) => {
      if (!name) return undefined;
      const v = processEnv[name];
      if (!v) throw new Error(`SSO provider "${p.id}": env var ${name} is empty`);
      return v;
    };
    const out: Provider = {
      ...p, label: p.label ?? DEFAULT_LABEL[p.type], jitEnabled: Boolean(p.org) && (p.jit ?? true),
      urls: { start: `${base}/v1/auth/sso/${p.id}/start`, callback: `${base}/v1/auth/sso/${p.id}/callback` },
    };
    if (p.type === "oidc" || p.type === "entra") {
      out.secret = p.clientSecret ?? fromEnv(p.clientSecretEnv);
      if (p.redirectUri) out.urls.callback = p.redirectUri;
      if (p.type === "entra") {
        out.issuerUrl = `${p.authority.replace(/\/$/, "")}/${p.tenantId.toLowerCase()}/v2.0`;
        const entra = out as Provider & z.infer<typeof EntraProviderZ>;
        entra.allowedTenants = (p.allowedTenants.length ? p.allowedTenants : [p.tenantId]).map((t) => t.toLowerCase());
      }
    } else if (p.type === "saml") {
      out.urls.callback = `${base}/v1/auth/saml/${p.id}/acs`;
      out.urls.metadata = `${base}/v1/auth/saml/${p.id}/metadata`;
      const certs = [...(Array.isArray(p.idpCert) ? p.idpCert : p.idpCert ? [p.idpCert] : [])];
      const fromVar = fromEnv(p.idpCertEnv);
      if (fromVar) certs.push(fromVar);
      if (certs.length === 0) throw new Error(`SSO provider "${p.id}": idpCert or idpCertEnv is required (signed assertions are mandatory)`);
      out.idpCerts = certs.map((c) => toPem(c));
      out.spPrivateKey = fromEnv(p.spPrivateKeyEnv);
      out.spCert = fromEnv(p.spCertEnv);
    } else if (p.type === "ldap") {
      if (p.url.startsWith("ldap://") && !env.LDAP_ALLOW_INSECURE) {
        throw new Error(`SSO provider "${p.id}": plain ldap:// is refused; use ldaps:// (LDAP_ALLOW_INSECURE=1 only for local development)`);
      }
      out.secret = p.bindPassword ?? fromEnv(p.bindPasswordEnv);
      out.tlsCa = fromEnv(p.tlsCaEnv);
      out.urls.start = `${base}/v1/auth/ldap/${p.id}/login`;
      out.urls.callback = out.urls.start;
    }
    if (p.jit && !p.org) throw new Error(`SSO provider "${p.id}": jit needs "org" (the slug people join)`);
    return out;
  });
}

/** The provider an email's domain is routed to, if any. */
export function providerForEmail(providers: Provider[], email: string): Provider | null {
  const domain = emailDomain(email);
  if (!domain) return null;
  return providers.find((p) => p.domains.includes(domain)) ?? null;
}
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  return email.slice(at + 1).trim().toLowerCase() || null;
}

export type { Role };
