/**
 * LDAP / Active Directory direct bind (ARCHITECTURE §16.3).
 *  1. Connect over LDAPS (plain ldap:// is refused unless LDAP_ALLOW_INSECURE=1, dev only).
 *  2. Bind as the service account (or anonymously) and find exactly one user by sAMAccountName or
 *     userPrincipalName. Every value placed in the filter is escaped (RFC 4515).
 *  3. Bind as that user's DN with the typed password (this is the authentication).
 *  4. Return email (mail, else UPN), display name and memberOf groups.
 * The client is injectable so tests run without a directory.
 */
import { Client } from "ldapts";
import type { LdapProvider, Provider } from "./config.js";
import { groupsFrom } from "./roles.js";

export interface LdapEntry { dn: string; [attr: string]: unknown }
export interface LdapClientLike {
  bind(dn: string, password?: string): Promise<void>;
  search(baseDn: string, opts: { scope: "sub"; filter: string; attributes: string[]; sizeLimit: number }): Promise<{ searchEntries: LdapEntry[] }>;
  unbind(): Promise<void>;
}
export type LdapClientFactory = (p: Provider & LdapProvider) => LdapClientLike;

export const defaultLdapClientFactory: LdapClientFactory = (p) => new Client({
  url: p.url, timeout: p.timeoutMs, connectTimeout: p.timeoutMs,
  tlsOptions: { minVersion: "TLSv1.2", ...(p.tlsCa ? { ca: [p.tlsCa] } : {}), rejectUnauthorized: true },
}) as unknown as LdapClientLike;

/** RFC 4515 filter value escaping: \ * ( ) NUL and every non-printable / non-ASCII byte. */
export function escapeLdapFilter(value: string): string {
  let out = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const ch = String.fromCharCode(byte);
    if (byte < 0x20 || byte > 0x7e || ch === "\\" || ch === "*" || ch === "(" || ch === ")") out += `\\${byte.toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return out;
}

/** The search filter for a typed login: "jdoe", "CORP\\jdoe" or "jdoe@corp.example.com". */
export function userFilter(login: string): string {
  let name = login.trim();
  const backslash = name.indexOf("\\");
  if (backslash > 0 && !name.includes("@")) name = name.slice(backslash + 1); // DOMAIN\user
  const sam = name.includes("@") ? name.slice(0, name.indexOf("@")) : name;
  const parts = [`(sAMAccountName=${escapeLdapFilter(sam)})`, `(userPrincipalName=${escapeLdapFilter(name)})`];
  if (name.includes("@")) parts.push(`(mail=${escapeLdapFilter(name)})`);
  return `(&(objectClass=user)(!(objectClass=computer))(|${parts.join("")}))`;
}

export class LdapAuthError extends Error {
  constructor(public reason: "invalid_credentials" | "not_found" | "ambiguous" | "directory_unavailable" | "no_email" | "disabled", message?: string) {
    super(message ?? reason);
  }
}

export interface LdapIdentity { subject: string; email: string; name: string; groups: string[] }

const first = (v: unknown): string | null => {
  const arr = groupsFrom(v);
  return arr[0] ?? null;
};
// AD userAccountControl ACCOUNTDISABLE flag.
const UAC_DISABLED = 0x2;

export async function ldapAuthenticate(p: Provider & LdapProvider, login: string, password: string, factory: LdapClientFactory = defaultLdapClientFactory): Promise<LdapIdentity> {
  // An empty password would make many directories perform an "unauthenticated bind" that succeeds.
  if (!password || !login.trim()) throw new LdapAuthError("invalid_credentials");
  const lookup = factory(p);
  let entry: LdapEntry;
  try {
    if (p.bindDn) await lookup.bind(p.bindDn, p.secret ?? "");
    const res = await lookup.search(p.baseDn, {
      scope: "sub", filter: userFilter(login), sizeLimit: 2,
      attributes: ["dn", "sAMAccountName", "userPrincipalName", "mail", "displayName", "cn", "memberOf", "objectGUID", "userAccountControl"],
    });
    if (res.searchEntries.length === 0) throw new LdapAuthError("not_found");
    if (res.searchEntries.length > 1) throw new LdapAuthError("ambiguous");
    entry = res.searchEntries[0]!;
  } catch (e) {
    if (e instanceof LdapAuthError) throw e;
    throw new LdapAuthError("directory_unavailable", (e as Error).message);
  } finally {
    await lookup.unbind().catch(() => {});
  }
  const uac = Number(first(entry.userAccountControl) ?? 0);
  if (uac & UAC_DISABLED) throw new LdapAuthError("disabled");

  const userClient = factory(p);
  try {
    await userClient.bind(entry.dn, password);
  } catch {
    throw new LdapAuthError("invalid_credentials");
  } finally {
    await userClient.unbind().catch(() => {});
  }
  const upn = first(entry.userPrincipalName);
  const email = (first(entry.mail) ?? upn ?? (p.upnSuffix && first(entry.sAMAccountName) ? `${first(entry.sAMAccountName)}@${p.upnSuffix}` : null))?.toLowerCase();
  if (!email || !email.includes("@")) throw new LdapAuthError("no_email");
  const guid = entry.objectGUID;
  const subject = Buffer.isBuffer(guid) ? guid.toString("hex") : first(guid) ?? entry.dn.toLowerCase();
  return {
    subject, email,
    name: (first(entry.displayName) ?? first(entry.cn) ?? email.split("@")[0]!).slice(0, 120),
    groups: groupsFrom(entry.memberOf),
  };
}
