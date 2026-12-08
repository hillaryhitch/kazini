/**
 * Credentials vault: AES-256-GCM envelope with a pluggable KeyProvider (env key, or per-org KMS-wrapped data keys).
 * Ciphertext, IV and auth tag are stored separately (base64). AAD binds a ciphertext to its org and
 * credential id so rows cannot be swapped between tenants.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface KeyProvider {
  /** Identifier persisted with each ciphertext so keys can rotate. */
  readonly currentKeyId: string;
  /** Per-tenant providers (KMS) pick the key id from the org; the id they return encodes the org so decrypt needs no org. */
  keyIdFor?(orgId: string): Promise<string>;
  getKey(keyId: string): Promise<Buffer>;
}

export class EnvKeyProvider implements KeyProvider {
  readonly currentKeyId = "env-v1";
  private readonly key: Buffer;
  constructor(base64Key: string) {
    const key = Buffer.from(base64Key, "base64");
    if (key.length !== 32) throw new Error("KZ_ENCRYPTION_KEY must be 32 bytes, base64 encoded");
    this.key = key;
  }
  async getKey(keyId: string): Promise<Buffer> {
    if (keyId !== this.currentKeyId) throw new Error(`Unknown encryption key id: ${keyId}`);
    return this.key;
  }
}

export interface Sealed { ciphertext: string; iv: string; tag: string; keyId: string }

export class Vault {
  constructor(private readonly keys: KeyProvider) {}

  async encrypt(plaintext: string, aad: string, orgId?: string): Promise<Sealed> {
    let keyId = this.keys.currentKeyId;
    if (this.keys.keyIdFor) {
      if (!orgId) throw new Error("This key provider needs the org id to encrypt");
      keyId = await this.keys.keyIdFor(orgId);
    }
    const key = await this.keys.getKey(keyId);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return { ciphertext: ct.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), keyId };
  }

  async decrypt(s: Sealed, aad: string): Promise<string> {
    const key = await this.keys.getKey(s.keyId);
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(s.iv, "base64"));
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(Buffer.from(s.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(s.ciphertext, "base64")), decipher.final()]).toString("utf8");
  }
}

export const credentialAad = (orgId: string, credentialId: string) => `kazini:credential:${orgId}:${credentialId}`;

/** Masked hint: never more than the last 4 characters of the longest secret value. */
export function maskSecret(data: Record<string, string>): string {
  const values = Object.values(data).filter((v) => typeof v === "string" && v.length > 0);
  if (values.length === 0) return "••••";
  const longest = values.reduce((a, b) => (b.length > a.length ? b : a));
  if (longest.length < 12) return "••••";
  return `••••${longest.slice(-4)}`;
}
