/**
 * OpenID Connect providers (generic OIDC: Okta, Google Workspace, Ping, Keycloak; and Microsoft
 * Entra ID), on openid-client. Authorization code flow with PKCE (S256), state and nonce.
 *
 * Email trust (ARCHITECTURE §16.1):
 *  - generic OIDC: the `email` claim only with `email_verified === true`.
 *  - Entra ID: Entra does not send `email_verified`. Kazini accepts `email`, else
 *    `preferred_username` (the UPN), ONLY when the token's `tid` is in the provider's
 *    `allowedTenants` (default: its own tenant). Tokens from any other tenant are refused.
 *  - every provider: when it lists `domains`, the email must be in one of them, so an IdP can
 *    never assert an address in a domain that belongs to someone else.
 */
import * as oidc from "openid-client";
import type { OidcLikeProvider, Provider } from "./config.js";
import { emailDomain } from "./config.js";
import { groupsFrom } from "./roles.js";

const discovered = new Map<string, Promise<oidc.Configuration>>();

export function oidcIssuer(p: Provider & OidcLikeProvider): string {
  return p.type === "entra" ? p.issuerUrl! : p.issuer;
}

export function oidcConfiguration(p: Provider & OidcLikeProvider, opts: { allowInsecure?: boolean } = {}): Promise<oidc.Configuration> {
  const key = `${p.id}|${oidcIssuer(p)}|${p.clientId}`;
  let hit = discovered.get(key);
  if (!hit) {
    hit = oidc.discovery(new URL(oidcIssuer(p)), p.clientId, p.secret ? undefined : { token_endpoint_auth_method: "none" },
      p.secret ? oidc.ClientSecretPost(p.secret) : oidc.None(), opts.allowInsecure ? { execute: [oidc.allowInsecureRequests] } : undefined)
      .catch((e) => { discovered.delete(key); throw e; });
    discovered.set(key, hit);
  }
  return hit;
}
/** Forget cached discovery documents (tests). */
export function resetOidcCache() { discovered.clear(); }

export interface OidcStartState { provider: string; verifier: string; state: string; nonce: string; next: string; at: number }

export async function oidcStart(p: Provider & OidcLikeProvider, next: string, opts: { allowInsecure?: boolean; loginHint?: string } = {}) {
  const c = await oidcConfiguration(p, opts);
  const verifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const url = oidc.buildAuthorizationUrl(c, {
    redirect_uri: p.urls.callback, scope: p.scopes, state, nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256",
    ...(opts.loginHint ? { login_hint: opts.loginHint } : {}),
    ...(p.type === "entra" ? { response_mode: "query" } : {}),
  });
  const st: OidcStartState = { provider: p.id, verifier, state, nonce, next, at: Date.now() };
  return { url: url.href, state: st };
}

export class SsoRejected extends Error {
  constructor(public reason: string) { super(reason); }
}

export interface OidcIdentity { subject: string; email: string; name: string | null; groups: string[]; tenantId?: string }

/** Finish the code flow and apply the email-trust rules above. */
export async function oidcCallback(p: Provider & OidcLikeProvider, currentUrl: URL, st: OidcStartState, opts: { allowInsecure?: boolean } = {}): Promise<OidcIdentity> {
  const c = await oidcConfiguration(p, opts);
  let claims: Record<string, unknown>;
  try {
    const tokens = await oidc.authorizationCodeGrant(c, currentUrl, { pkceCodeVerifier: st.verifier, expectedState: st.state, expectedNonce: st.nonce, idTokenExpected: true });
    claims = (tokens.claims() ?? {}) as Record<string, unknown>;
  } catch {
    throw new SsoRejected("token_exchange");
  }
  return identityFromClaims(p, claims);
}

/** Pure claim checks (unit-tested). */
export function identityFromClaims(p: Provider & OidcLikeProvider, claims: Record<string, unknown>): OidcIdentity {
  const sub = typeof claims.sub === "string" ? claims.sub : null;
  if (!sub) throw new SsoRejected("no_subject");
  let email: string | null = null;
  let tenantId: string | undefined;
  if (p.type === "entra") {
    tenantId = typeof claims.tid === "string" ? claims.tid.toLowerCase() : undefined;
    if (!tenantId || !p.allowedTenants.includes(tenantId)) throw new SsoRejected("tenant_not_allowed");
    const candidate = typeof claims.email === "string" && claims.email.includes("@") ? claims.email
      : typeof claims.preferred_username === "string" && claims.preferred_username.includes("@") ? claims.preferred_username : null;
    email = candidate?.toLowerCase() ?? null;
  } else {
    if (typeof claims.email === "string" && claims.email_verified === true) email = claims.email.toLowerCase();
  }
  if (!email) throw new SsoRejected("no_verified_email");
  if (p.domains.length && !p.domains.includes(emailDomain(email) ?? "")) throw new SsoRejected("email_domain_not_allowed");
  const claimNames = Array.isArray(p.groupsClaim) ? p.groupsClaim : [p.groupsClaim];
  const groups = claimNames.flatMap((n) => groupsFrom(claims[n]));
  const name = typeof claims.name === "string" ? claims.name.slice(0, 120) : null;
  return { subject: `${tenantId ? `${tenantId}:` : ""}${sub}`, email, name, groups, ...(tenantId ? { tenantId } : {}) };
}
