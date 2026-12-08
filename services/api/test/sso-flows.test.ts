/**
 * End-to-end sign-in flows against the real app with mocked identity providers:
 *  - OIDC (authorization code + PKCE + state + nonce) against a local mock issuer,
 *  - SAML 2.0 ACS with responses signed by a throwaway test IdP key (and unsigned / tampered ones),
 *  - LDAP direct bind with a mocked directory client,
 *  - home realm discovery, the public provider list, SSO-only enforcement, rate limiting.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { createHash, generateKeyPairSync, randomUUID, sign as rsaSign, type KeyObject } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { SignedXml } from "xml-crypto";
import { and, eq } from "drizzle-orm";
import { Client, cookiesOf, createOrg, createUser, makeApp, ownerDb, PASSWORD, uniq, type TestApp } from "./helpers.js";
import { auditLogs, memberships, orgs, users } from "../src/db/schema.js";
import type { LdapClientLike, LdapEntry } from "../src/lib/sso/ldap.js";
import { resetOidcCache } from "../src/lib/sso/oidc.js";

// ---------------------------------------------------------------- mock OIDC issuer
const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
class MockIssuer {
  server!: Server; url = ""; key: KeyObject; kid = "test-key";
  codes = new Map<string, { claims: Record<string, unknown>; challenge: string; nonce: string; redirectUri: string }>();
  tokenCalls: Record<string, string>[] = [];
  constructor() { this.key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey; }
  async start() {
    this.server = createServer((req, res) => {
      const u = new URL(req.url!, this.url);
      const json = (o: unknown, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      if (u.pathname === "/.well-known/openid-configuration") return json({
        issuer: this.url, authorization_endpoint: `${this.url}/authorize`, token_endpoint: `${this.url}/token`, jwks_uri: `${this.url}/jwks`,
        response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_post"],
      });
      if (u.pathname === "/jwks") {
        const pub = this.key.export({ format: "jwk" }) as Record<string, string>;
        return json({ keys: [{ kty: pub.kty, n: pub.n, e: pub.e, kid: this.kid, alg: "RS256", use: "sig" }] });
      }
      if (u.pathname === "/token" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          const p = Object.fromEntries(new URLSearchParams(body));
          this.tokenCalls.push(p);
          const entry = this.codes.get(p.code ?? "");
          if (!entry) return json({ error: "invalid_grant" }, 400);
          if (b64u(createHash("sha256").update(p.code_verifier ?? "").digest()) !== entry.challenge) return json({ error: "invalid_grant", error_description: "PKCE" }, 400);
          if (p.redirect_uri !== entry.redirectUri || p.client_secret !== "okta-secret") return json({ error: "invalid_client" }, 401);
          this.codes.delete(p.code!);
          const now = Math.floor(Date.now() / 1000);
          return json({ access_token: "at", token_type: "Bearer", expires_in: 300, id_token: this.jwt({ iss: this.url, aud: "kazini-test", iat: now, exp: now + 300, nonce: entry.nonce, ...entry.claims }) });
        });
        return;
      }
      json({ error: "not_found" }, 404);
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    const a = this.server.address() as { port: number };
    this.url = `http://127.0.0.1:${a.port}`;
  }
  jwt(claims: Record<string, unknown>) {
    const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: this.kid }));
    const body = b64u(JSON.stringify(claims));
    return `${head}.${body}.${b64u(rsaSign("sha256", Buffer.from(`${head}.${body}`), this.key))}`;
  }
  stop() { return new Promise<void>((r) => this.server.close(() => r())); }
}

// ---------------------------------------------------------------- SAML helpers
function makeCert(dir: string, name: string) {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, `${name}.key`), "-out", join(dir, `${name}.crt`), "-days", "2", "-subj", `/CN=${name}`], { stdio: "ignore" });
  return { key: readFileSync(join(dir, `${name}.key`), "utf8"), cert: readFileSync(join(dir, `${name}.crt`), "utf8") };
}
const IDP_ISSUER = "http://adfs.corp.example.com/adfs/services/trust";
function samlResponse(o: { requestId: string; acs: string; audience: string; email: string; groups?: string[]; issuer?: string }) {
  const now = new Date();
  const iso = (ms: number) => new Date(now.getTime() + ms).toISOString();
  const attrs = [
    `<saml:Attribute Name="http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress"><saml:AttributeValue>${o.email}</saml:AttributeValue></saml:Attribute>`,
    `<saml:Attribute Name="http://schemas.microsoft.com/identity/claims/displayname"><saml:AttributeValue>Jane Doe</saml:AttributeValue></saml:Attribute>`,
    ...(o.groups?.length ? [`<saml:Attribute Name="http://schemas.microsoft.com/ws/2008/06/identity/claims/groups">${o.groups.map((g) => `<saml:AttributeValue>${g}</saml:AttributeValue>`).join("")}</saml:Attribute>`] : []),
  ].join("");
  return `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${randomUUID()}" Version="2.0" IssueInstant="${iso(0)}" Destination="${o.acs}" InResponseTo="${o.requestId}">`
    + `<saml:Issuer>${o.issuer ?? IDP_ISSUER}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`
    + `<saml:Assertion ID="_a${randomUUID()}" Version="2.0" IssueInstant="${iso(0)}"><saml:Issuer>${o.issuer ?? IDP_ISSUER}</saml:Issuer>`
    + `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${o.email}</saml:NameID>`
    + `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${iso(300_000)}" Recipient="${o.acs}" InResponseTo="${o.requestId}"/></saml:SubjectConfirmation></saml:Subject>`
    + `<saml:Conditions NotBefore="${iso(-60_000)}" NotOnOrAfter="${iso(300_000)}"><saml:AudienceRestriction><saml:Audience>${o.audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`
    + `<saml:AuthnStatement AuthnInstant="${iso(0)}" SessionIndex="_s1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`
    + `<saml:AttributeStatement>${attrs}</saml:AttributeStatement></saml:Assertion></samlp:Response>`;
}
function signAssertion(xml: string, key: string, cert: string) {
  const sig = new SignedXml({
    privateKey: key, publicCert: cert,
    signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256", canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#",
  });
  sig.addReference({
    xpath: "//*[local-name(.)='Assertion']", digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256",
    transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"],
  });
  sig.computeSignature(xml, { location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: "after" } });
  return sig.getSignedXml();
}

// ---------------------------------------------------------------- app under test
const issuer = new MockIssuer();
let t: TestApp;
let orgSlug: string;
let orgId: string;
let idp: { key: string; cert: string };
let rogue: { key: string; cert: string };
const directory: { entries: LdapEntry[]; passwords: Record<string, string> } = { entries: [], passwords: {} };
const ldapFactory = () => ({
  async bind(dn: string, pw?: string) { if (directory.passwords[dn] !== pw) throw new Error("49 invalid credentials"); },
  async search() { return { searchEntries: directory.entries }; },
  async unbind() {},
} satisfies LdapClientLike);

beforeAll(async () => {
  await issuer.start();
  resetOidcCache();
  const dir = mkdtempSync(join(tmpdir(), "kz-saml-"));
  idp = makeCert(dir, "test-idp");
  rogue = makeCert(dir, "rogue-idp");
  orgSlug = uniq("sso-org");
  const org = await createOrg({ slug: orgSlug, kind: "internal" });
  orgId = org.id;
  t = await makeApp({
    OIDC_ALLOW_INSECURE: "1",
    TEST_IDP_CERT: idp.cert,
    SSO_PROVIDERS: JSON.stringify([
      { id: "okta", type: "oidc", label: "Okta", issuer: issuer.url, clientId: "kazini-test", clientSecret: "okta-secret", domains: ["acme.co.ke"], org: orgSlug,
        roleMapping: { "kazini-admins": "admin", "kazini-managers": "manager" } },
      { id: "adfs", type: "saml", label: "Corporate AD (ADFS)", entryPoint: "https://adfs.corp.example.com/adfs/ls/", idpCertEnv: "TEST_IDP_CERT", idpIssuer: IDP_ISSUER,
        domains: ["corp.example.com"], org: orgSlug, roleMapping: { "Kazini Managers": "manager" } },
      { id: "ad", type: "ldap", label: "Active Directory", url: "ldaps://dc1.branch.example.com", baseDn: "DC=branch,DC=example,DC=com", bindDn: "CN=svc,DC=branch", bindPassword: "svc-pw",
        domains: ["branch.example.com"], org: orgSlug, roleMapping: { "Kazini Admins": "admin" } },
    ]),
  }, { sso: { ldapClientFactory: ldapFactory } });
});
afterAll(async () => { await t.app.close(); await issuer.stop(); });

const web = () => t.app.kz.config.WEB_ORIGIN;
async function audit(action: string, targetId?: string) {
  return ownerDb.select().from(auditLogs).where(and(eq(auditLogs.action, action), ...(targetId ? [eq(auditLogs.targetId, targetId)] : [])));
}
async function meWith(cookies: Record<string, string>) {
  return t.app.inject({ method: "GET", url: "/v1/auth/me", cookies });
}

describe("public provider list and home realm discovery", () => {
  it("lists providers (no domains, org or secrets) for the sign-in page", async () => {
    const r = await t.app.inject({ method: "GET", url: "/v1/auth/providers" });
    expect(r.statusCode).toBe(200);
    expect(r.json().providers).toEqual([
      { id: "okta", type: "oidc", label: "Okta", kind: "redirect", startUrl: "/api/v1/auth/sso/okta/start" },
      { id: "adfs", type: "saml", label: "Corporate AD (ADFS)", kind: "redirect", startUrl: "/api/v1/auth/sso/adfs/start" },
      { id: "ad", type: "ldap", label: "Active Directory", kind: "password" },
    ]);
    expect(r.body).not.toMatch(/acme\.co\.ke|okta-secret|svc-pw|BEGIN CERTIFICATE/);
  });

  it("routes a work email to its provider, and falls back to options for unknown domains", async () => {
    const d = (email: string) => t.app.inject({ method: "POST", url: "/v1/auth/discover", payload: { email } });
    expect((await d("Jane@ACME.co.ke")).json()).toMatchObject({ domain: "acme.co.ke", provider: { id: "okta", kind: "redirect" }, password: true });
    expect((await d("j@branch.example.com")).json()).toMatchObject({ provider: { id: "ad", kind: "password" } });
    expect((await d("someone@gmail.com")).json()).toMatchObject({ provider: null, password: true, ssoOnly: false });
    expect((await d("nope")).statusCode).toBe(400);
  });

  it("rate limits discovery and SSO starts per IP", async () => {
    const small = await makeApp({ SSO_RATE_LIMIT_MAX: "3" });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) codes.push((await small.app.inject({ method: "POST", url: "/v1/auth/discover", payload: { email: "a@b.co" } })).statusCode);
      expect(codes.slice(0, 3)).toEqual([200, 200, 200]);
      expect(codes.slice(3)).toEqual([429, 429]);
    } finally { await small.app.close(); }
  });
});

describe("OIDC (mock issuer)", () => {
  async function startFlow(next = "/team") {
    const r = await t.app.inject({ method: "GET", url: `/v1/auth/sso/okta/start?next=${encodeURIComponent(next)}` });
    expect(r.statusCode).toBe(302);
    const loc = new URL(r.headers.location as string);
    expect(loc.origin + loc.pathname).toBe(`${issuer.url}/authorize`);
    const q = Object.fromEntries(loc.searchParams);
    expect(q).toMatchObject({ response_type: "code", client_id: "kazini-test", code_challenge_method: "S256", scope: "openid email profile" });
    expect(q.state && q.nonce && q.code_challenge).toBeTruthy();
    return { q, cookies: cookiesOf(r) };
  }
  const callback = (q: Record<string, string>, cookies: Record<string, string>, code: string, state = q.state!) =>
    t.app.inject({ method: "GET", url: `/v1/auth/sso/okta/callback?code=${code}&state=${state}`, cookies });

  it("completes the code flow with PKCE, provisions the user just-in-time and maps groups to a role", async () => {
    const { q, cookies } = await startFlow("/team");
    const email = `${uniq("jane")}@acme.co.ke`;
    issuer.codes.set("code-1", { claims: { sub: uniq("okta-sub"), email, email_verified: true, name: "Jane Okta", groups: ["kazini-managers", "Everyone"] }, challenge: q.code_challenge!, nonce: q.nonce!, redirectUri: q.redirect_uri! });
    const r = await callback(q, cookies, "code-1");
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe(`${web()}/team`);
    expect(issuer.tokenCalls.at(-1)!.code_verifier).toBeTruthy();
    const me = await meWith(cookiesOf(r));
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ user: { email }, role: "manager", currentOrg: { id: orgId } });
    const [u] = await ownerDb.select().from(users).where(eq(users.email, email));
    expect(u!.passwordHash).toBeNull();
    expect((await audit("auth.user_provisioned", u!.id))[0]!.data).toMatchObject({ provider: "okta", role: "manager", roleSource: "mapping" });
    expect(await audit("auth.sso_login")).not.toHaveLength(0);
  });

  it("re-syncs the role from groups on every sign-in and audits the change", async () => {
    const sub = uniq("okta-sub");
    const email = `${uniq("sam")}@acme.co.ke`;
    const signIn = async (groups: string[], code: string) => {
      const { q, cookies } = await startFlow();
      issuer.codes.set(code, { claims: { sub, email, email_verified: true, groups }, challenge: q.code_challenge!, nonce: q.nonce!, redirectUri: q.redirect_uri! });
      return callback(q, cookies, code);
    };
    expect((await meWith(cookiesOf(await signIn(["kazini-admins"], "c-a")))).json().role).toBe("admin");
    expect((await meWith(cookiesOf(await signIn([], "c-b")))).json().role).toBe("member"); // safe default
    const [u] = await ownerDb.select().from(users).where(eq(users.email, email));
    const changes = await audit("auth.role_changed", u!.id);
    expect(changes.map((c) => c.data)).toEqual([expect.objectContaining({ from: "admin", to: "member", provider: "okta" })]);
  });

  it("refuses unverified emails, foreign domains, a wrong state and a missing state cookie", async () => {
    const fail = async (claims: Record<string, unknown>, mutate?: (x: { q: Record<string, string>; cookies: Record<string, string> }) => void) => {
      const s = await startFlow();
      const code = uniq("code");
      issuer.codes.set(code, { claims: { sub: uniq("s"), ...claims }, challenge: s.q.code_challenge!, nonce: s.q.nonce!, redirectUri: s.q.redirect_uri! });
      mutate?.(s);
      const r = await callback(s.q, s.cookies, code);
      expect(r.statusCode).toBe(302);
      expect(r.cookies.find((c) => c.name === "kz_session")).toBeUndefined();
      return new URL(r.headers.location as string).searchParams.get("reason");
    };
    expect(await fail({ email: "x@acme.co.ke", email_verified: false })).toBe("no_verified_email");
    expect(await fail({ email: "ceo@victim.com", email_verified: true })).toBe("email_domain_not_allowed");
    expect(await fail({ email: "x@acme.co.ke", email_verified: true }, (s) => { s.q.state = "forged-state"; })).toBe("token_exchange");
    expect(await fail({ email: "x@acme.co.ke", email_verified: true }, (s) => { s.cookies = {}; })).toBe("missing_state");
    const failed = await audit("auth.login_failed");
    expect(failed.some((f) => (f.data as { reason?: string }).reason === "email_domain_not_allowed")).toBe(true);
  });

  it("only follows same-site relative next paths", async () => {
    const { q, cookies } = await startFlow("https://evil.example/steal");
    issuer.codes.set("code-next", { claims: { sub: uniq("s"), email: `${uniq("n")}@acme.co.ke`, email_verified: true }, challenge: q.code_challenge!, nonce: q.nonce!, redirectUri: q.redirect_uri! });
    expect((await callback(q, cookies, "code-next")).headers.location).toBe(`${web()}/`);
  });
});

describe("SAML 2.0 (ADFS-style IdP)", () => {
  const acs = () => `${web()}/api/v1/auth/saml/adfs/acs`;
  const sp = () => `${web()}/api/v1/auth/saml/adfs/metadata`;
  async function startSaml() {
    const r = await t.app.inject({ method: "GET", url: "/v1/auth/sso/adfs/start?next=/approvals" });
    expect(r.statusCode).toBe(302);
    const loc = new URL(r.headers.location as string);
    expect(loc.origin).toBe("https://adfs.corp.example.com");
    const xml = inflateRawSync(Buffer.from(loc.searchParams.get("SAMLRequest")!, "base64")).toString("utf8");
    expect(xml).toContain(`AssertionConsumerServiceURL="${acs()}"`);
    expect(loc.searchParams.get("RelayState")).toBe("/approvals");
    return /ID="([^"]+)"/.exec(xml)![1]!;
  }
  const post = (xml: string, relay = "/approvals") => t.app.inject({
    method: "POST", url: "/v1/auth/saml/adfs/acs", headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ SAMLResponse: Buffer.from(xml).toString("base64"), RelayState: relay }).toString(),
  });
  const reason = (r: { headers: Record<string, unknown> }) => new URL(String(r.headers.location)).searchParams.get("reason");

  it("serves SP metadata with the ACS URL and entity id", async () => {
    const r = await t.app.inject({ method: "GET", url: "/v1/auth/saml/adfs/metadata" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("samlmetadata+xml");
    expect(r.body).toContain(`entityID="${sp()}"`);
    expect(r.body).toContain(`Location="${acs()}"`);
    expect(r.body).toContain("WantAssertionsSigned=\"true\"");
  });

  it("accepts a signed assertion, signs the user in and maps groups", async () => {
    const id = await startSaml();
    const email = `${uniq("ad")}@corp.example.com`;
    const r = await post(signAssertion(samlResponse({ requestId: id, acs: acs(), audience: sp(), email, groups: ["Kazini Managers"] }), idp.key, idp.cert));
    expect(r.statusCode).toBe(303);
    expect(r.headers.location).toBe(`${web()}/approvals`);
    const me = await meWith(cookiesOf(r));
    expect(me.json()).toMatchObject({ user: { email }, role: "manager" });
  });

  it("rejects a replayed response (InResponseTo already consumed)", async () => {
    const id = await startSaml();
    const xml = signAssertion(samlResponse({ requestId: id, acs: acs(), audience: sp(), email: `${uniq("r")}@corp.example.com` }), idp.key, idp.cert);
    expect((await post(xml)).headers.location).not.toContain("error=");
    const again = await post(xml);
    expect(reason(again)).toBe("invalid_assertion");
    expect(again.cookies.find((c) => c.name === "kz_session")).toBeUndefined();
  });

  it("rejects unsigned, tampered, wrongly signed, wrong-audience, wrong-issuer and unsolicited responses", async () => {
    const email = () => `${uniq("x")}@corp.example.com`;
    const cases: [string, (id: string) => string][] = [
      ["unsigned", (id) => samlResponse({ requestId: id, acs: acs(), audience: sp(), email: email() })],
      ["tampered", (id) => signAssertion(samlResponse({ requestId: id, acs: acs(), audience: sp(), email: "jane@corp.example.com" }), idp.key, idp.cert).replace(/jane@corp\.example\.com/g, "ceo@corp.example.com")],
      ["rogue key", (id) => signAssertion(samlResponse({ requestId: id, acs: acs(), audience: sp(), email: email() }), rogue.key, rogue.cert)],
      ["audience", (id) => signAssertion(samlResponse({ requestId: id, acs: acs(), audience: "https://someone-else.example/sp", email: email() }), idp.key, idp.cert)],
      ["issuer", (id) => signAssertion(samlResponse({ requestId: id, acs: acs(), audience: sp(), email: email(), issuer: "http://evil.example/trust" }), idp.key, idp.cert)],
      ["unsolicited", () => signAssertion(samlResponse({ requestId: "_never-requested", acs: acs(), audience: sp(), email: email() }), idp.key, idp.cert)],
    ];
    for (const [name, build] of cases) {
      const id = await startSaml();
      const r = await post(build(id));
      expect(r.statusCode, name).toBe(303);
      expect(reason(r), name).toBe("invalid_assertion");
      expect(r.cookies.find((c) => c.name === "kz_session"), name).toBeUndefined();
    }
    const [ceo] = await ownerDb.select().from(users).where(eq(users.email, "ceo@corp.example.com"));
    expect(ceo).toBeUndefined();
  });

  it("refuses assertions for emails outside the provider's domains", async () => {
    const id = await startSaml();
    const r = await post(signAssertion(samlResponse({ requestId: id, acs: acs(), audience: sp(), email: "boss@acme.co.ke" }), idp.key, idp.cert));
    expect(reason(r)).toBe("email_domain_not_allowed");
  });
});

describe("LDAP / Active Directory (mocked directory)", () => {
  const dn = "CN=Ann Admin,OU=Staff,DC=branch,DC=example,DC=com";
  beforeAll(() => {
    directory.entries = [{ dn, sAMAccountName: "aadmin", userPrincipalName: "aadmin@branch.example.com", mail: "ann.admin@branch.example.com", displayName: "Ann Admin", memberOf: ["CN=Kazini Admins,OU=Groups,DC=branch"] }];
    directory.passwords = { "CN=svc,DC=branch": "svc-pw", [dn]: "Directory-Pass-1" };
  });
  const login = (username: string, password: string) => t.app.inject({ method: "POST", url: "/v1/auth/ldap/ad/login", payload: { username, password } });

  it("binds as the user, provisions them and maps memberOf to a role", async () => {
    const r = await login("BRANCH\\aadmin", "Directory-Pass-1");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ user: { email: "ann.admin@branch.example.com" }, role: "admin" });
    expect(r.cookies.find((c) => c.name === "kz_session")?.httpOnly).toBe(true);
  });

  it("rejects a wrong password with a generic error and audits the failure", async () => {
    const r = await login("aadmin", "nope");
    expect(r.statusCode).toBe(401);
    expect(r.json().error.code).toBe("invalid_credentials");
    const failed = await audit("auth.login_failed", "ad");
    expect(failed.some((f) => (f.data as { reason?: string }).reason === "invalid_credentials")).toBe(true);
  });

  it("returns 404 for an unknown directory and 400 for an empty password", async () => {
    expect((await t.app.inject({ method: "POST", url: "/v1/auth/ldap/nope/login", payload: { username: "a", password: "b" } })).statusCode).toBe(404);
    expect((await login("aadmin", "")).statusCode).toBe(400);
  });
});

describe("SSO-only enforcement", () => {
  it("turns off passwords for the org's SSO domains; owners and admins keep a break-glass login", async () => {
    const { c: owner } = await (async () => {
      const u = await createUser(orgId, "owner");
      const c = new Client(t.app);
      await c.login(u.email, PASSWORD, orgId);
      return { c };
    })();
    // Only domains of providers bound to this org in env can be covered; free text is refused.
    expect((await owner.patch("/v1/orgs/current", { settings: { auth: { ssoOnly: true, domains: ["gmail.com"] } } })).statusCode).toBe(400);
    const on = await owner.patch("/v1/orgs/current", { settings: { auth: { ssoOnly: true } } });
    expect(on.statusCode).toBe(200);
    expect(on.json().org.settings.auth).toEqual({ ssoOnly: true, domains: ["acme.co.ke", "branch.example.com", "corp.example.com"] });

    const created = await createUser(orgId, "member");
    const [m] = await ownerDb.update(users).set({ email: `${uniq("pw")}@acme.co.ke` }).where(eq(users.id, created.id)).returning();
    const denied2 = await t.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: m!.email, password: PASSWORD } });
    expect(denied2.statusCode).toBe(403);
    expect(denied2.json().error.code).toBe("sso_required");
    expect((await t.app.inject({ method: "POST", url: "/v1/auth/discover", payload: { email: m!.email } })).json()).toMatchObject({ password: false, ssoOnly: true, provider: { id: "okta" } });

    await ownerDb.update(memberships).set({ role: "admin" }).where(and(eq(memberships.orgId, orgId), eq(memberships.userId, m!.id)));
    const breakGlass = await t.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: m!.email, password: PASSWORD } });
    expect(breakGlass.statusCode).toBe(200);
    expect(await audit("auth.break_glass_login")).not.toHaveLength(0);

    await owner.patch("/v1/orgs/current", { settings: { auth: { ssoOnly: false } } });
    const [o] = await ownerDb.select().from(orgs).where(eq(orgs.id, orgId));
    expect((o!.settings as { auth: { ssoOnly: boolean } }).auth.ssoOnly).toBe(false);
  });

  it("shows admins the SSO configuration read-only, without secrets", async () => {
    const u = await createUser(orgId, "admin");
    const c = new Client(t.app);
    await c.login(u.email, PASSWORD, orgId);
    const r = await c.get("/v1/auth/sso/config");
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.providers.map((p: { id: string }) => p.id)).toEqual(["okta", "adfs", "ad"]);
    expect(body.providers[0]).toMatchObject({ domains: ["acme.co.ke"], appliesToThisOrg: true, roleMapping: { "kazini-admins": "admin" }, testUrl: "/api/v1/auth/sso/okta/start?next=%2Fsettings%3Ftab%3Dsso" });
    expect(body.providers[2].testUrl).toBe("/login?provider=ad");
    expect(r.body).not.toMatch(/okta-secret|svc-pw|BEGIN CERTIFICATE|PRIVATE KEY/);
    const m = await createUser(orgId, "member");
    const mc = new Client(t.app);
    await mc.login(m.email, PASSWORD, orgId);
    expect((await mc.get("/v1/auth/sso/config")).statusCode).toBe(403);
  });
});
