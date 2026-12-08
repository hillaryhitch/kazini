import { createSign } from "node:crypto";
import { ConnectorError } from "../../framework/errors.js";

/** Drop undefined values (keeps null). */
export function compact<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export function truncate(s: string, max: number): { text: string; truncated: boolean } {
  return s.length > max ? { text: s.slice(0, max), truncated: true } : { text: s, truncated: false };
}

/** Kenyan MSISDN normalisation: 07XXXXXXXX / 01XXXXXXXX / +2547… -> 2547XXXXXXXX. */
export function normalizeKePhone(phone: string): string {
  const digits = phone.replace(/[\s()-]/g, "").replace(/^\+/, "");
  let out = digits;
  if (/^0[17]\d{8}$/.test(digits)) out = `254${digits.slice(1)}`;
  else if (/^[17]\d{8}$/.test(digits)) out = `254${digits}`;
  if (!/^254[17]\d{8}$/.test(out)) throw new ConnectorError("invalid_input", "Phone number must be a valid Kenyan mobile number (e.g. 2547XXXXXXXX)");
  return out;
}

/** E.164 check (+ and 8-15 digits). */
export function assertE164(phone: string, field = "to"): string {
  const p = phone.replace(/[\s()-]/g, "");
  if (!/^\+[1-9]\d{7,14}$/.test(p)) throw new ConnectorError("invalid_input", `"${field}" must be an E.164 phone number like +254712345678`);
  return p;
}

export function base64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64url(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

/** Require an https URL (for credential-bearing base URLs such as Jira sites and Salesforce instances). */
export function httpsBase(raw: string, field: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConnectorError("invalid_input", `${field} must be a valid URL`);
  }
  if (u.protocol !== "https:") throw new ConnectorError("invalid_input", `${field} must use https`);
  return u.origin + u.pathname.replace(/\/+$/, "");
}

/** Path segment encoder that refuses traversal. */
export function seg(v: string | number, name = "id"): string {
  const s = String(v);
  if (!s || s === "." || s === "..") throw new ConnectorError("invalid_input", `Invalid ${name}`);
  return encodeURIComponent(s);
}

/** Header-injection-safe single line. */
export function oneLine(s: string): string {
  return s.replace(/[\r\n]+/g, " ").trim();
}

export function toArray<T>(v: T | T[] | undefined): T[] {
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

/** RS256-signed JWT (service-account style). `privateKeyPem` never leaves this function. */
export function signRs256Jwt(privateKeyPem: string, header: Record<string, unknown>, claims: Record<string, unknown>): string {
  const signingInput = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT", ...header }))}.${base64url(JSON.stringify(claims))}`;
  let sig: Buffer;
  try {
    sig = createSign("RSA-SHA256").update(signingInput).sign(privateKeyPem.replace(/\\n/g, "\n"));
  } catch {
    throw new ConnectorError("credential_mismatch", "The private key could not be used to sign (expecting an unencrypted PEM RSA key)");
  }
  return `${signingInput}.${base64url(sig)}`;
}
