/** Wire protocol of Kazini Link: Ed25519 signed, nonce-protected, expiring command frames and signed results. */
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, createHash } from "node:crypto";

export const PROTOCOL_VERSION = 1;
export const COMMAND_TTL_MS = 60_000;

export const OPS = [
  "fs.list", "fs.read", "fs.write", "fs.mkdir", "fs.move", "fs.delete", "fs.search", "fs.hash", "cmd.run",
  "browser.tabs", "browser.read", "browser.fill", "browser.download", "screen.capture", "screen.input", "sync.push", "grants.set", "perm.set", "notify", "kill", "ping",
] as const;
export type Op = (typeof OPS)[number];

export interface CommandFrame {
  type: "cmd"; v: number; id: string; deviceId: string; runId: string | null; hireId: string | null; op: Op;
  args: Record<string, unknown>; grantVersion: number; nonce: string; iat: number; exp: number; sig?: string;
}
export interface ResultFrame { type: "result"; id: string; ok: boolean; data?: unknown; error?: { code: string; message: string }; sig?: string }

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

export function generateKeypair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"), privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64") };
}
/** Deterministic server key from a secret, so it survives restarts without another stored secret. */
export function keypairFromSeed(secret: string, label = "kazini-link-server"): { publicKey: string; privateKey: string } {
  const seed = createHash("sha256").update(`${label}|${secret}`).digest();
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const priv = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  return { publicKey: createPublicKey(priv).export({ type: "spki", format: "der" }).toString("base64"), privateKey: pkcs8.toString("base64") };
}
const priv = (b64: string) => createPrivateKey({ key: Buffer.from(b64, "base64"), format: "der", type: "pkcs8" });
const pub = (b64: string) => createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" });

export function signBytes(message: string, privateKey: string): string { return sign(null, Buffer.from(message), priv(privateKey)).toString("base64"); }
export function verifyBytes(message: string, sig: string, publicKey: string): boolean {
  try { return verify(null, Buffer.from(message), pub(publicKey), Buffer.from(sig, "base64")); } catch { return false; }
}
const body = <T extends { sig?: string }>(f: T): string => canonicalJson({ ...f, sig: undefined });
export function signFrame<T extends CommandFrame | ResultFrame>(frame: T, privateKey: string): T { return { ...frame, sig: signBytes(body(frame), privateKey) }; }
export function verifyFrame(frame: CommandFrame | ResultFrame, publicKey: string): boolean { return !!frame.sig && verifyBytes(body(frame), frame.sig, publicKey); }

/** Sign or verify any JSON object (prompt frames etc.): the `sig` field is excluded from the signed body. */
export function signObject<T extends { sig?: string }>(o: T, privateKey: string): T { return { ...o, sig: signBytes(canonicalJson({ ...o, sig: undefined }), privateKey) }; }
export function verifyObject(o: { sig?: string }, publicKey: string): boolean { return !!o.sig && verifyBytes(canonicalJson({ ...o, sig: undefined }), o.sig, publicKey); }

export const authMessage = (nonce: string) => `kazini-link-auth|${nonce}`;
export const newNonce = () => randomBytes(16).toString("base64url");

export function makeCommand(p: { deviceId: string; runId?: string | null; hireId?: string | null; op: Op; args?: Record<string, unknown>; grantVersion: number; id?: string }, serverPrivateKey: string, now = Date.now(), ttlMs = COMMAND_TTL_MS): CommandFrame {
  return signFrame<CommandFrame>({ type: "cmd", v: PROTOCOL_VERSION, id: p.id ?? randomBytes(9).toString("base64url"), deviceId: p.deviceId, runId: p.runId ?? null, hireId: p.hireId ?? null, op: p.op, args: p.args ?? {}, grantVersion: p.grantVersion, nonce: newNonce(), iat: now, exp: now + ttlMs }, serverPrivateKey);
}

export type VerifyError = "bad-signature" | "wrong-device" | "expired" | "not-yet-valid" | "replay" | "unknown-op" | "stale-grants" | "bad-version";
/** Companion-side verifier: signature, device binding, validity window, replay, grant version monotonicity. */
export class CommandVerifier {
  private seen = new Map<string, number>();
  private maxGrantVersion = 0;
  constructor(private readonly o: { deviceId: string; serverPublicKey: string; skewMs?: number }) {}
  verify(f: CommandFrame, now = Date.now()): { ok: true } | { ok: false; error: VerifyError } {
    const skew = this.o.skewMs ?? 30_000;
    if (f.type !== "cmd" || f.v !== PROTOCOL_VERSION) return { ok: false, error: "bad-version" };
    if (!verifyFrame(f, this.o.serverPublicKey)) return { ok: false, error: "bad-signature" };
    if (f.deviceId !== this.o.deviceId) return { ok: false, error: "wrong-device" };
    if (!OPS.includes(f.op)) return { ok: false, error: "unknown-op" };
    if (f.exp - f.iat > COMMAND_TTL_MS * 2) return { ok: false, error: "expired" };
    if (now > f.exp) return { ok: false, error: "expired" };
    if (f.iat > now + skew) return { ok: false, error: "not-yet-valid" };
    for (const [n, e] of this.seen) if (e < now) this.seen.delete(n);
    if (this.seen.has(f.nonce) || this.seen.has("id:" + f.id)) return { ok: false, error: "replay" };
    if (f.grantVersion < this.maxGrantVersion) return { ok: false, error: "stale-grants" };
    this.seen.set(f.nonce, f.exp + skew); this.seen.set("id:" + f.id, f.exp + skew);
    this.maxGrantVersion = Math.max(this.maxGrantVersion, f.grantVersion);
    return { ok: true };
  }
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** 10 characters of Crockford base32 (50 bits), shown as XXXXX-XXXXX. */
export function newPairingCode(): string {
  const b = randomBytes(10);
  const s = Array.from(b, (x) => CROCKFORD[x % 32]).join("");
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}
export function normalizePairingCode(c: string): string | null {
  const s = c.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return s.length === 10 && [...s].every((ch) => CROCKFORD.includes(ch)) ? `${s.slice(0, 5)}-${s.slice(5)}` : null;
}
export const sha256Hex = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
