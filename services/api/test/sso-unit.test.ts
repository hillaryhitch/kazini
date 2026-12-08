import { describe, expect, it } from "vitest";
import { loadProviders, providerForEmail, type LdapProvider, type OidcLikeProvider, type Provider } from "../src/lib/sso/config.js";
import { cnOf, mapGroupsToRole, resolveRole } from "../src/lib/sso/roles.js";
import { escapeLdapFilter, LdapAuthError, ldapAuthenticate, userFilter, type LdapClientLike, type LdapEntry } from "../src/lib/sso/ldap.js";
import { identityFromClaims, SsoRejected } from "../src/lib/sso/oidc.js";

const WEB = "https://kazini.example.com";
const TENANT = "11111111-2222-4333-8444-555555555555";
const load = (providers: unknown[], extra: Record<string, unknown> = {}, env: Record<string, string> = {}) =>
  loadProviders({ WEB_ORIGIN: WEB, SSO_PROVIDERS: JSON.stringify(providers), ...extra }, env);

describe("provider registry", () => {
  it("keeps the legacy OIDC_* variables working as provider 'oidc'", () => {
    const [p] = loadProviders({ WEB_ORIGIN: WEB, OIDC_ISSUER: "https://idp.example.com", OIDC_CLIENT_ID: "kazini", OIDC_CLIENT_SECRET: "s3cret", OIDC_REDIRECT_URI: `${WEB}/api/v1/auth/oidc/callback` });
    expect(p).toMatchObject({ id: "oidc", type: "oidc", secret: "s3cret", urls: { callback: `${WEB}/api/v1/auth/oidc/callback` } });
  });

  it("parses several providers, reads secrets from named env vars and derives callback URLs", () => {
    const ps = load([
      { id: "entra", type: "entra", tenantId: TENANT, clientId: "c1", clientSecretEnv: "ENTRA_SECRET", domains: ["corp.example.com"], org: "acme" },
      { id: "okta", type: "oidc", issuer: "https://acme.okta.com", clientId: "c2", domains: ["acme.co.ke"] },
      { id: "adfs", type: "saml", entryPoint: "https://adfs.example.com/adfs/ls/", idpCertEnv: "ADFS_CERT", idpIssuer: "http://adfs.example.com/adfs/services/trust" },
      { id: "ad", type: "ldap", url: "ldaps://dc1.corp.example.com", baseDn: "DC=corp,DC=example,DC=com", bindDn: "CN=svc,DC=corp", bindPasswordEnv: "AD_PW" },
    ], {}, { ENTRA_SECRET: "entra-secret", ADFS_CERT: "MIIBszCCAVmgAwIBAgIUAbc=", AD_PW: "pw" });
    expect(ps.map((p) => p.id)).toEqual(["entra", "okta", "adfs", "ad"]);
    const entra = ps[0] as Provider & OidcLikeProvider;
    expect(entra.secret).toBe("entra-secret");
    expect(entra.issuerUrl).toBe(`https://login.microsoftonline.com/${TENANT}/v2.0`);
    expect(entra.urls.callback).toBe(`${WEB}/api/v1/auth/sso/entra/callback`);
    expect(entra.jitEnabled).toBe(true);
    expect((entra as unknown as { allowedTenants: string[] }).allowedTenants).toEqual([TENANT]);
    expect(ps[2]!.urls).toMatchObject({ callback: `${WEB}/api/v1/auth/saml/adfs/acs`, metadata: `${WEB}/api/v1/auth/saml/adfs/metadata` });
    expect(ps[2]!.idpCerts![0]).toContain("-----BEGIN CERTIFICATE-----");
    expect(ps[3]!.secret).toBe("pw");
    expect(ps[1]!.jitEnabled).toBe(false); // no org: invitation-only
  });

  it("refuses insecure or ambiguous configuration at boot", () => {
    expect(() => load([{ id: "ad", type: "ldap", url: "ldap://dc1", baseDn: "DC=corp" }])).toThrow(/ldaps/);
    expect(() => load([{ id: "ad", type: "ldap", url: "ldap://dc1", baseDn: "DC=corp" }], { LDAP_ALLOW_INSECURE: true })).not.toThrow();
    expect(() => load([{ id: "sx", type: "saml", entryPoint: "https://idp.example.com/x" }])).toThrow(/idpCert/);
    expect(() => load([
      { id: "pa", type: "oidc", issuer: "https://a.example", clientId: "a", domains: ["acme.com"] },
      { id: "pb", type: "oidc", issuer: "https://b.example", clientId: "b", domains: ["acme.com"] },
    ])).toThrow(/mapped to both/);
    expect(() => load([{ id: "pe", type: "entra", tenantId: "organizations", clientId: "c" }])).toThrow(/GUID/);
    expect(() => load([{ id: "po", type: "oidc", issuer: "https://a.example", clientId: "a", jit: true }])).toThrow(/jit needs "org"/);
    expect(() => load([{ id: "po", type: "oidc", issuer: "https://a.example", clientId: "a", clientSecretEnv: "MISSING" }])).toThrow(/MISSING/);
    expect(() => loadProviders({ WEB_ORIGIN: WEB, SSO_PROVIDERS: "{nope" })).toThrow(/valid JSON/);
  });

  it("routes an email to the provider that owns its domain (home realm discovery)", () => {
    const ps = load([
      { id: "okta", type: "oidc", issuer: "https://acme.okta.com", clientId: "c2", domains: ["acme.co.ke"] },
      { id: "ad", type: "ldap", url: "ldaps://dc1", baseDn: "DC=corp", domains: ["corp.example.com"] },
    ]);
    expect(providerForEmail(ps, "Jane@ACME.co.ke")?.id).toBe("okta");
    expect(providerForEmail(ps, "j@corp.example.com")?.id).toBe("ad");
    expect(providerForEmail(ps, "j@sub.acme.co.ke")).toBeNull();
    expect(providerForEmail(ps, "j@gmail.com")).toBeNull();
    expect(providerForEmail(ps, "not-an-email")).toBeNull();
  });
});

describe("group -> role mapping", () => {
  const mapping = { "Kazini Admins": "admin", "kazini-managers": "manager", "4f1c0000-0000-4000-8000-000000000001": "viewer" } as const;
  it("maps by name, object id or LDAP CN, case-insensitively, and picks the highest role", () => {
    expect(mapGroupsToRole(["kazini-managers"], mapping)).toBe("manager");
    expect(mapGroupsToRole(["CN=Kazini Admins,OU=Groups,DC=corp,DC=example,DC=com"], mapping)).toBe("admin");
    expect(mapGroupsToRole(["KAZINI-MANAGERS", "kazini admins"], mapping)).toBe("admin");
    expect(mapGroupsToRole(["4F1C0000-0000-4000-8000-000000000001"], mapping)).toBe("viewer");
    expect(mapGroupsToRole(["Everyone"], mapping)).toBeNull();
    expect(cnOf("CN=Ops\\, Nairobi,OU=G,DC=corp")).toBe("Ops, Nairobi");
  });
  it("uses the safe default when nothing matches and leaves roles alone when mapping is off", () => {
    const p = { roleMapping: { ...mapping }, defaultRole: "member" as const, syncRoles: true };
    expect(resolveRole(p, ["Everyone"], null)).toEqual({ role: "member", source: "default" });
    expect(resolveRole(p, ["Kazini Admins"], "member")).toEqual({ role: "admin", source: "mapping" });
    expect(resolveRole(p, [], "admin")).toEqual({ role: "member", source: "default" }); // re-sync demotes
    expect(resolveRole({ ...p, syncRoles: false }, ["Kazini Admins"], "member")).toEqual({ role: "member", source: "existing" });
    expect(resolveRole({ roleMapping: {}, defaultRole: "member", syncRoles: true }, ["Kazini Admins"], "manager")).toEqual({ role: "manager", source: "existing" });
  });
});

describe("OIDC / Entra email trust", () => {
  const [okta, entra] = load([
    { id: "okta", type: "oidc", issuer: "https://acme.okta.com", clientId: "c", domains: ["acme.co.ke"] },
    { id: "entra", type: "entra", tenantId: TENANT, clientId: "c", groupsClaim: ["groups", "roles"] },
  ]) as (Provider & OidcLikeProvider)[];
  const reason = (fn: () => unknown) => { try { fn(); return "ok"; } catch (e) { return (e as SsoRejected).reason; } };

  it("generic OIDC needs email_verified === true and an allowed domain", () => {
    expect(identityFromClaims(okta!, { sub: "1", email: "Jane@acme.co.ke", email_verified: true, groups: ["kazini-managers"] }))
      .toMatchObject({ email: "jane@acme.co.ke", groups: ["kazini-managers"], subject: "1" });
    expect(reason(() => identityFromClaims(okta!, { sub: "1", email: "jane@acme.co.ke" }))).toBe("no_verified_email");
    expect(reason(() => identityFromClaims(okta!, { sub: "1", email: "jane@acme.co.ke", email_verified: "true" }))).toBe("no_verified_email");
    expect(reason(() => identityFromClaims(okta!, { sub: "1", email: "ceo@other.com", email_verified: true }))).toBe("email_domain_not_allowed");
    expect(reason(() => identityFromClaims(okta!, { email: "jane@acme.co.ke", email_verified: true }))).toBe("no_subject");
  });

  it("Entra accepts email or preferred_username only from an allow-listed tenant", () => {
    expect(identityFromClaims(entra!, { sub: "s", tid: TENANT, preferred_username: "J.Doe@corp.example.com", roles: ["Kazini.Admin"] }))
      .toMatchObject({ email: "j.doe@corp.example.com", groups: ["Kazini.Admin"], tenantId: TENANT, subject: `${TENANT}:s` });
    expect(identityFromClaims(entra!, { sub: "s", tid: TENANT, email: "jane@corp.example.com", preferred_username: "x@y.onmicrosoft.com" }).email).toBe("jane@corp.example.com");
    expect(reason(() => identityFromClaims(entra!, { sub: "s", tid: "99999999-2222-4333-8444-555555555555", email: "jane@corp.example.com" }))).toBe("tenant_not_allowed");
    expect(reason(() => identityFromClaims(entra!, { sub: "s", email: "jane@corp.example.com" }))).toBe("tenant_not_allowed");
    expect(reason(() => identityFromClaims(entra!, { sub: "s", tid: TENANT, preferred_username: "not-an-email" }))).toBe("no_verified_email");
  });
});

describe("LDAP", () => {
  it("escapes filter values (RFC 4515) so input cannot change the filter", () => {
    expect(escapeLdapFilter("a*b(c)d\\e")).toBe("a\\2ab\\28c\\29d\\5ce");
    expect(escapeLdapFilter("x\u0000y")).toBe("x\\00y");
    expect(escapeLdapFilter("Nyambura")).toBe("Nyambura");
    expect(escapeLdapFilter("é")).toBe("\\c3\\a9");
    const f = userFilter("*)(objectClass=*");
    expect(f).not.toContain("(objectClass=*)(");
    expect(f).toContain("sAMAccountName=\\2a\\29\\28objectClass=\\2a");
    expect(userFilter("CORP\\jdoe")).toContain("(sAMAccountName=jdoe)");
    expect(userFilter("jdoe@corp.example.com")).toContain("(userPrincipalName=jdoe@corp.example.com)");
    expect(userFilter("jdoe@corp.example.com")).toContain("(sAMAccountName=jdoe)");
  });

  const [ad] = load([{ id: "ad", type: "ldap", url: "ldaps://dc1.corp.example.com", baseDn: "DC=corp,DC=example,DC=com", bindDn: "CN=svc,DC=corp", bindPassword: "svc-pw" }]) as (Provider & LdapProvider)[];
  const user: LdapEntry = {
    dn: "CN=Jane Doe,OU=Staff,DC=corp,DC=example,DC=com", sAMAccountName: "jdoe", userPrincipalName: "jdoe@corp.example.com", mail: "Jane.Doe@corp.example.com",
    displayName: "Jane Doe", memberOf: ["CN=Kazini Admins,OU=Groups,DC=corp,DC=example,DC=com", "CN=Everyone,DC=corp"], objectGUID: Buffer.from("0123456789abcdef"), userAccountControl: "512",
  };
  function mockDirectory(entries: LdapEntry[], passwords: Record<string, string>) {
    const calls: { binds: [string, string | undefined][]; filters: string[] } = { binds: [], filters: [] };
    const factory = () => {
      const c: LdapClientLike = {
        async bind(dn, pw) { calls.binds.push([dn, pw]); if (passwords[dn] !== pw) throw new Error("49 invalid credentials"); },
        async search(_base, o) { calls.filters.push(o.filter); return { searchEntries: entries }; },
        async unbind() {},
      };
      return c;
    };
    return { factory, calls };
  }

  it("binds as the service account, finds the user, then binds as the user and reads memberOf", async () => {
    const dir = mockDirectory([user], { "CN=svc,DC=corp": "svc-pw", [user.dn]: "Correct-Horse-1" });
    const id = await ldapAuthenticate(ad!, "CORP\\jdoe", "Correct-Horse-1", dir.factory);
    expect(id).toEqual({ subject: Buffer.from("0123456789abcdef").toString("hex"), email: "jane.doe@corp.example.com", name: "Jane Doe", groups: user.memberOf });
    expect(dir.calls.binds).toEqual([["CN=svc,DC=corp", "svc-pw"], [user.dn, "Correct-Horse-1"]]);
    expect(dir.calls.filters[0]).toContain("(sAMAccountName=jdoe)");
  });

  it("rejects wrong passwords, empty passwords, unknown, ambiguous and disabled accounts", async () => {
    const ok = { "CN=svc,DC=corp": "svc-pw", [user.dn]: "Correct-Horse-1" };
    const reason = async (p: Promise<unknown>) => p.then(() => "ok", (e: LdapAuthError) => e.reason);
    expect(await reason(ldapAuthenticate(ad!, "jdoe", "wrong", mockDirectory([user], ok).factory))).toBe("invalid_credentials");
    const empty = mockDirectory([user], ok);
    expect(await reason(ldapAuthenticate(ad!, "jdoe", "", empty.factory))).toBe("invalid_credentials");
    expect(empty.calls.binds).toHaveLength(0); // never attempts an unauthenticated bind
    expect(await reason(ldapAuthenticate(ad!, "ghost", "x", mockDirectory([], ok).factory))).toBe("not_found");
    expect(await reason(ldapAuthenticate(ad!, "j*", "x", mockDirectory([user, { ...user, dn: "CN=Other" }], ok).factory))).toBe("ambiguous");
    expect(await reason(ldapAuthenticate(ad!, "jdoe", "Correct-Horse-1", mockDirectory([{ ...user, userAccountControl: "514" }], ok).factory))).toBe("disabled");
    expect(await reason(ldapAuthenticate(ad!, "jdoe", "Correct-Horse-1", mockDirectory([user], { ...ok, "CN=svc,DC=corp": "rotated" }).factory))).toBe("directory_unavailable");
  });
});
