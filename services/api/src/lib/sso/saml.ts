/**
 * SAML 2.0 service provider (ARCHITECTURE §16.2), on @node-saml/node-saml.
 *  - Signed assertions are required (wantAssertionsSigned) and verified against the configured IdP
 *    certificate(s); the Issuer is checked when idpIssuer is set.
 *  - Audience = our SP entity id.
 *  - InResponseTo is always validated: every AuthnRequest id is stored in auth_sso_state and
 *    consumed atomically when its response arrives (an unsolicited or second response fails).
 *  - Replay: each assertion id is remembered until it expires (rejectReplayedAssertions).
 * State lives in Postgres so any api instance can finish a sign-in that another one started.
 */
import { SAML, ValidateInResponseTo, type CacheItem, type CacheProvider, type Profile } from "@node-saml/node-saml";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { authSsoState } from "../../db/schema.js";
import type { Provider, SamlProvider } from "./config.js";
import { groupsFrom } from "./roles.js";

const REQUEST_TTL_MS = 10 * 60_000;

/** CacheProvider backed by auth_sso_state, namespaced per provider. */
export class DbSamlCache implements CacheProvider {
  constructor(private readonly database: Database, private readonly provider: string) {}
  private k(key: string, kind: "saml_request" | "saml_assertion") { return `${kind}:${this.provider}:${key}`; }
  async saveAsync(key: string, value: string): Promise<CacheItem | null> {
    const createdAt = Date.now();
    await this.database.db.insert(authSsoState).values({
      key: this.k(key, "saml_request"), provider: this.provider, kind: "saml_request", value, expiresAt: new Date(createdAt + REQUEST_TTL_MS),
    }).onConflictDoNothing();
    return { value, createdAt };
  }
  async getAsync(key: string): Promise<string | null> {
    const [r] = await this.database.db.select().from(authSsoState)
      .where(and(eq(authSsoState.key, this.k(key, "saml_request")), gt(authSsoState.expiresAt, new Date()))).limit(1);
    return r?.value ?? null;
  }
  async removeAsync(key: string | null): Promise<string | null> {
    if (!key) return null;
    const [r] = await this.database.db.delete(authSsoState).where(eq(authSsoState.key, this.k(key, "saml_request"))).returning();
    return r?.value ?? null;
  }
  async consumeAsync(key: string): Promise<string | null> {
    const [r] = await this.database.db.delete(authSsoState)
      .where(and(eq(authSsoState.key, this.k(key, "saml_request")), gt(authSsoState.expiresAt, new Date()))).returning();
    return r?.value ?? null;
  }
  async saveIfAbsentAsync(key: string, value: string, expiresAtMs: number): Promise<boolean> {
    const rows = await this.database.db.insert(authSsoState).values({
      key: this.k(key, "saml_assertion"), provider: this.provider, kind: "saml_assertion", value,
      expiresAt: new Date(Math.max(expiresAtMs, Date.now() + 60_000)),
    }).onConflictDoNothing().returning({ key: authSsoState.key });
    return rows.length === 1;
  }
}

/** Drop expired request/assertion ids (called opportunistically). */
export async function purgeSsoState(database: Database) {
  await database.db.delete(authSsoState).where(lt(authSsoState.expiresAt, sql`now()`));
}

export function spEntityId(p: Provider & SamlProvider): string {
  return p.spEntityId ?? p.urls.metadata!;
}

export function samlFor(p: Provider & SamlProvider, cache: CacheProvider): SAML {
  return new SAML({
    callbackUrl: p.urls.callback,
    entryPoint: p.entryPoint,
    issuer: spEntityId(p),
    audience: spEntityId(p),
    idpCert: p.idpCerts!,
    ...(p.idpIssuer ? { idpIssuer: p.idpIssuer } : {}),
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false, // ADFS signs the assertion by default; the response signature is optional
    validateInResponseTo: ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: REQUEST_TTL_MS,
    rejectReplayedAssertions: true,
    cacheProvider: cache,
    acceptedClockSkewMs: p.clockSkewMs,
    maxAssertionAgeMs: p.maxAssertionAgeMs,
    identifierFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
    disableRequestedAuthnContext: true, // let ADFS choose (Windows integrated auth, MFA, ...)
    signatureAlgorithm: "sha256",
    ...(p.spPrivateKey ? { privateKey: p.spPrivateKey } : {}),
  });
}

export function samlMetadata(p: Provider & SamlProvider, cache: CacheProvider): string {
  return samlFor(p, cache).generateServiceProviderMetadata(null, p.spCert ?? null);
}

export interface SamlIdentity { subject: string; email: string | null; name: string | null; groups: string[]; issuer: string }

const pick = (profile: Profile, names: string | string[]): unknown => {
  for (const n of Array.isArray(names) ? names : [names]) {
    const v = profile[n];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
};

/** Validate a POSTed SAMLResponse and extract the identity. Throws on any validation failure. */
export async function samlValidate(p: Provider & SamlProvider, cache: CacheProvider, samlResponse: string): Promise<SamlIdentity> {
  const { profile } = await samlFor(p, cache).validatePostResponseAsync({ SAMLResponse: samlResponse });
  if (!profile) throw new Error("no_profile");
  const emailAttr = groupsFrom(pick(profile, p.emailAttribute))[0] ?? null;
  const nameIdEmail = p.nameIdIsEmail && /emailAddress$/i.test(profile.nameIDFormat ?? "") && profile.nameID?.includes("@") ? profile.nameID : null;
  const email = (emailAttr ?? nameIdEmail)?.toLowerCase() ?? null;
  const name = groupsFrom(pick(profile, p.nameAttribute))[0] ?? null;
  const groups = (Array.isArray(p.groupsAttribute) ? p.groupsAttribute : [p.groupsAttribute]).flatMap((a) => groupsFrom(profile[a]));
  return { subject: profile.nameID, email, name, groups, issuer: profile.issuer };
}
