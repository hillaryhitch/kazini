/**
 * IDE gateway core (ARCHITECTURE §18): per-hire keys, request screening and the fake upstream used
 * with KZ_FAKE_LLM=1. HTTP wiring lives in routes/gateway.ts.
 */
import { BlockList, isIP } from "node:net";
import { sql } from "drizzle-orm";
import { GATEWAY_KEY_PREFIX, GatewayPolicy } from "@kazini/shared";
import type { Database } from "../db/client.js";
import { randomToken, safeEqual, sha256 } from "./crypto.js";
import { findSecret, redactPii, redactSecretsInTranscript } from "./memory-guard.js";

// ---- keys ----
/** `kzk_` + 32 random bytes (base64url, 43 chars). Only sha256(key) is stored. */
export function generateKey(): { key: string; prefix: string; hash: string } {
  const key = `${GATEWAY_KEY_PREFIX}${randomToken(32)}`;
  return { key, prefix: key.slice(0, GATEWAY_KEY_PREFIX.length + 8), hash: sha256(key) };
}

export interface ResolvedKey {
  id: string; orgId: string; hireId: string; status: string; expiresAt: Date | null; ipAllowlist: string[]; rateLimitPerMin: number;
}

/** Pull the key from x-api-key or `Authorization: Bearer`. */
export function extractKey(headers: Record<string, string | string[] | undefined>): string | null {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const bearer = one(headers.authorization)?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const k = one(headers["x-api-key"]) ?? bearer ?? null;
  return k && k.startsWith(GATEWAY_KEY_PREFIX) && k.length >= 40 && k.length <= 200 ? k : null;
}

export async function resolveKey(database: Database, key: string): Promise<ResolvedKey | null> {
  const hash = sha256(key);
  const [r] = await database.db.execute<{ id: string; org_id: string; hire_id: string; status: string; expires_at: Date | null; ip_allowlist: string[]; rate_limit_per_min: number }>(
    sql`select * from kz_gateway_key_lookup(${hash})`);
  if (!r) return null;
  // The lookup is by hash; compare again in constant time before trusting the row.
  if (!safeEqual(sha256(key), hash)) return null;
  return { id: r.id, orgId: r.org_id, hireId: r.hire_id, status: r.status, expiresAt: r.expires_at ? new Date(r.expires_at) : null, ipAllowlist: r.ip_allowlist ?? [], rateLimitPerMin: r.rate_limit_per_min };
}

export const keyUsable = (k: ResolvedKey, now = new Date()) => k.status === "active" && (!k.expiresAt || k.expiresAt.getTime() > now.getTime());

/** Exact addresses or IPv4/IPv6 CIDRs. */
export function ipAllowed(list: string[], ip: string): boolean {
  if (list.length === 0) return true;
  const addr = ip.replace(/^::ffff:/, "");
  const fam = isIP(addr);
  if (!fam) return false;
  const bl = new BlockList();
  for (const entry of list) {
    const [net, bits] = entry.split("/");
    const nf = isIP(net ?? "");
    if (!net || !nf) continue;
    if (bits === undefined) bl.addAddress(net, nf === 4 ? "ipv4" : "ipv6");
    else bl.addSubnet(net, Number(bits), nf === 4 ? "ipv4" : "ipv6");
  }
  return bl.check(addr, fam === 4 ? "ipv4" : "ipv6");
}
export const validIpEntry = (e: string) => {
  const [net, bits] = e.split("/");
  const f = isIP(net ?? "");
  if (!f) return false;
  return bits === undefined || (/^\d+$/.test(bits) && Number(bits) <= (f === 4 ? 32 : 128));
};

/** Per-key sliding window (per api instance). */
export class KeyRateLimiter {
  private hits = new Map<string, number[]>();
  check(id: string, limit: number, now = Date.now()): { ok: boolean; retryAfterS: number } {
    const arr = (this.hits.get(id) ?? []).filter((t) => now - t < 60_000);
    if (arr.length >= limit) { this.hits.set(id, arr); return { ok: false, retryAfterS: Math.max(1, Math.ceil((arr[0]! + 60_000 - now) / 1000)) }; }
    arr.push(now);
    this.hits.set(id, arr);
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (!v.some((t) => now - t < 60_000)) this.hits.delete(k);
    return { ok: true, retryAfterS: 0 };
  }
}

// ---- policy ----
export function policyOf(settings: Record<string, unknown> | null | undefined): GatewayPolicy {
  const p = GatewayPolicy.safeParse((settings ?? {}).gateway ?? {});
  return p.success ? p.data : GatewayPolicy.parse({});
}

export type Api = "anthropic" | "openai";
export interface ChatMessageLike { role?: string; content?: unknown }

/** Every text string in a request body that a user wrote (system, messages, tool results). */
function mapText(body: Record<string, unknown>, fn: (s: string) => string): void {
  const block = (b: unknown): unknown => {
    if (typeof b === "string") return fn(b);
    if (b && typeof b === "object") {
      const o = b as Record<string, unknown>;
      if (typeof o.text === "string") o.text = fn(o.text);
      if (typeof o.content === "string") o.content = fn(o.content);
      else if (Array.isArray(o.content)) o.content = o.content.map(block);
    }
    return b;
  };
  if (typeof body.system === "string") body.system = fn(body.system);
  else if (Array.isArray(body.system)) body.system = body.system.map(block);
  if (Array.isArray(body.messages)) for (const m of body.messages as ChatMessageLike[]) {
    if (typeof m.content === "string") m.content = fn(m.content);
    else if (Array.isArray(m.content)) m.content = m.content.map(block);
  }
}
export function collectText(body: Record<string, unknown>): string {
  const out: string[] = [];
  mapText(JSON.parse(JSON.stringify(body)) as Record<string, unknown>, (s) => { out.push(s); return s; });
  return out.join("\n");
}

export type ScreenOutcome = { action: "pass" } | { action: "block"; reason: string } | { action: "redact"; redactions: number };
/** Screen (and for "redact", rewrite in place) the prompt for secrets and personal data. */
export function screenBody(body: Record<string, unknown>, mode: GatewayPolicy["screening"]): ScreenOutcome {
  if (mode === "off") return { action: "pass" };
  if (mode === "block") {
    const text = collectText(body);
    const secret = findSecret(text);
    if (secret) return { action: "block", reason: `prompt contains a secret (${secret})` };
    const pii = redactPii(text, false);
    const n = Object.values(pii.redactions).reduce((a, b) => a + b, 0);
    if (n > 0) return { action: "block", reason: "prompt contains personal data" };
    return { action: "pass" };
  }
  let n = 0;
  mapText(body, (s) => {
    const a = redactSecretsInTranscript(s);
    const b = redactPii(a.content, false);
    n += a.redactions + Object.values(b.redactions).reduce((x, y) => x + y, 0);
    return b.content;
  });
  return n > 0 ? { action: "redact", redactions: n } : { action: "pass" };
}

export const estimateTokens = (s: string) => Math.ceil(s.length / 4);

// ---- fake upstream (KZ_FAKE_LLM=1 and no LiteLLM) ----
export function fakeReplyText(body: Record<string, unknown>): string {
  const msgs = (Array.isArray(body.messages) ? body.messages : []) as ChatMessageLike[];
  const last = [...msgs].reverse().find((m) => m.role === "user");
  const t: string[] = [];
  if (last) mapText({ messages: [last] }, (s) => { t.push(s); return s; });
  const q = (t.join(" ").replace(/\s+/g, " ").trim() || "your request").slice(0, 160);
  return `[offline model] Received: ${q}`;
}
