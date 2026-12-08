/**
 * Key providers for the vault (ARCHITECTURE.md §32).
 *
 * - `local`: one 32-byte key from KZ_ENCRYPTION_KEY (dev, small installs).
 * - `kms`: AWS KMS envelope encryption. Every org has its own 256-bit data key, stored only in wrapped form
 *   (encrypted by the KMS customer master key) in `org_data_keys`. Data keys are unwrapped on demand, cached in
 *   memory for a short time, and never persisted in plaintext. Ciphertext carries the key id
 *   `kms:<orgId>:<version>`, so rotating an org's key (new version) never breaks old rows.
 */
import { and, desc, eq } from "drizzle-orm";
import type { AppConfig } from "../config.js";
import type { Database } from "../db/client.js";
import { orgDataKeys } from "../db/schema.js";
import { EnvKeyProvider, type KeyProvider } from "./vault.js";

/** The slice of KMS the provider needs. */
export interface KmsApi {
  generateDataKey(cmkId: string, context: Record<string, string>): Promise<{ plaintext: Buffer; wrapped: Buffer; cmkId: string }>;
  decrypt(wrapped: Buffer, context: Record<string, string>): Promise<Buffer>;
  encrypt(cmkId: string, plaintext: Buffer, context: Record<string, string>): Promise<Buffer>;
}

/** The minimal AWS SDK client surface (`client.send(command)`), so tests can pass a fake. */
export interface KmsSdkClient { send(command: unknown): Promise<any> }
export interface KmsCommands {
  GenerateDataKeyCommand: new (input: any) => unknown;
  DecryptCommand: new (input: any) => unknown;
  EncryptCommand: new (input: any) => unknown;
}

export class AwsKmsApi implements KmsApi {
  constructor(private readonly client: KmsSdkClient, private readonly cmd: KmsCommands) {}
  async generateDataKey(cmkId: string, context: Record<string, string>) {
    const r = await this.client.send(new this.cmd.GenerateDataKeyCommand({ KeyId: cmkId, KeySpec: "AES_256", EncryptionContext: context }));
    if (!r?.Plaintext || !r?.CiphertextBlob) throw new Error("KMS GenerateDataKey returned no key");
    return { plaintext: Buffer.from(r.Plaintext), wrapped: Buffer.from(r.CiphertextBlob), cmkId: String(r.KeyId ?? cmkId) };
  }
  async decrypt(wrapped: Buffer, context: Record<string, string>) {
    const r = await this.client.send(new this.cmd.DecryptCommand({ CiphertextBlob: wrapped, EncryptionContext: context }));
    if (!r?.Plaintext) throw new Error("KMS Decrypt returned no plaintext");
    return Buffer.from(r.Plaintext);
  }
  async encrypt(cmkId: string, plaintext: Buffer, context: Record<string, string>) {
    const r = await this.client.send(new this.cmd.EncryptCommand({ KeyId: cmkId, Plaintext: plaintext, EncryptionContext: context }));
    if (!r?.CiphertextBlob) throw new Error("KMS Encrypt returned no ciphertext");
    return Buffer.from(r.CiphertextBlob);
  }
}

/** Real client from @aws-sdk/client-kms. Credentials come from the default AWS provider chain (instance/task role, IRSA...). */
export async function createAwsKmsApi(opts: { region: string; endpoint?: string }): Promise<KmsApi> {
  const sdk = await import("@aws-sdk/client-kms");
  const client = new sdk.KMSClient({ region: opts.region, ...(opts.endpoint ? { endpoint: opts.endpoint } : {}) });
  return new AwsKmsApi(client as unknown as KmsSdkClient, sdk as unknown as KmsCommands);
}

/** Bind the wrapped key to its org (and version) so a wrapped key cannot be replayed for another tenant. */
export const dataKeyContext = (orgId: string, version: number) => ({ app: "kazini", purpose: "org-data-key", org_id: orgId, version: String(version) });
export const kmsKeyId = (orgId: string, version: number) => `kms:${orgId}:${version}`;
export function parseKmsKeyId(id: string): { orgId: string; version: number } | null {
  const m = /^kms:([0-9a-f-]{36}):(\d{1,6})$/.exec(id);
  return m ? { orgId: m[1]!, version: Number(m[2]) } : null;
}

export interface DataKeyRow { orgId: string; version: number; kmsKeyId: string; wrappedKey: string }
export interface DataKeyStore {
  latest(orgId: string): Promise<DataKeyRow | null>;
  get(orgId: string, version: number): Promise<DataKeyRow | null>;
  /** Insert; returns false when that (org, version) already exists (lost a race). */
  insert(row: DataKeyRow): Promise<boolean>;
}

export class PgDataKeyStore implements DataKeyStore {
  constructor(private readonly database: Database) {}
  private map(r: typeof orgDataKeys.$inferSelect): DataKeyRow { return { orgId: r.orgId, version: r.version, kmsKeyId: r.kmsKeyId, wrappedKey: r.wrappedKey }; }
  async latest(orgId: string) {
    return this.database.withOrg(orgId, async (tx) => {
      const [r] = await tx.select().from(orgDataKeys).where(eq(orgDataKeys.orgId, orgId)).orderBy(desc(orgDataKeys.version)).limit(1);
      return r ? this.map(r) : null;
    });
  }
  async get(orgId: string, version: number) {
    return this.database.withOrg(orgId, async (tx) => {
      const [r] = await tx.select().from(orgDataKeys).where(and(eq(orgDataKeys.orgId, orgId), eq(orgDataKeys.version, version)));
      return r ? this.map(r) : null;
    });
  }
  async insert(row: DataKeyRow) {
    return this.database.withOrg(row.orgId, async (tx) => {
      const r = await tx.insert(orgDataKeys).values(row).onConflictDoNothing().returning({ v: orgDataKeys.version });
      return r.length === 1;
    });
  }
}

export interface KmsKeyProviderOptions {
  cmkId: string;
  kms: KmsApi;
  store: DataKeyStore;
  /** Decrypt-only provider for rows written before the switch (key id "env-v1"). */
  legacy?: KeyProvider;
  cacheSeconds?: number;
  now?: () => number;
}

export class KmsKeyProvider implements KeyProvider {
  /** Never used for encryption: the vault asks keyIdFor(orgId). */
  readonly currentKeyId = "kms";
  private readonly cache = new Map<string, { key: Buffer; at: number }>();
  private readonly latestCache = new Map<string, { id: string; at: number }>();
  private readonly ttl: number;
  private readonly now: () => number;
  constructor(private readonly o: KmsKeyProviderOptions) {
    this.ttl = (o.cacheSeconds ?? 300) * 1000;
    this.now = o.now ?? Date.now;
  }

  async keyIdFor(orgId: string): Promise<string> {
    const hit = this.latestCache.get(orgId);
    if (hit && this.now() - hit.at < this.ttl) return hit.id;
    let row = await this.o.store.latest(orgId);
    if (!row) row = await this.createVersion(orgId, 1);
    const id = kmsKeyId(orgId, row.version);
    this.latestCache.set(orgId, { id, at: this.now() });
    return id;
  }

  /** Rotate: new data key version for this org. Old versions stay so existing ciphertext keeps decrypting. */
  async rotate(orgId: string): Promise<string> {
    const cur = await this.o.store.latest(orgId);
    const row = await this.createVersion(orgId, (cur?.version ?? 0) + 1);
    this.latestCache.delete(orgId);
    return kmsKeyId(orgId, row.version);
  }

  private async createVersion(orgId: string, version: number): Promise<DataKeyRow> {
    const g = await this.o.kms.generateDataKey(this.o.cmkId, dataKeyContext(orgId, version));
    const row: DataKeyRow = { orgId, version, kmsKeyId: g.cmkId, wrappedKey: g.wrapped.toString("base64") };
    if (await this.o.store.insert(row)) {
      this.cache.set(kmsKeyId(orgId, version), { key: g.plaintext, at: this.now() });
      return row;
    }
    g.plaintext.fill(0); // another process won the race: drop ours and use the stored key
    const existing = await this.o.store.get(orgId, version);
    if (!existing) throw new Error("Data key insert conflict but no row found");
    return existing;
  }

  async getKey(keyId: string): Promise<Buffer> {
    const parsed = parseKmsKeyId(keyId);
    if (!parsed) {
      if (this.o.legacy) return this.o.legacy.getKey(keyId);
      throw new Error(`Unknown encryption key id: ${keyId}`);
    }
    const hit = this.cache.get(keyId);
    if (hit && this.now() - hit.at < this.ttl) return hit.key;
    const row = await this.o.store.get(parsed.orgId, parsed.version);
    if (!row) throw new Error(`Unknown encryption key id: ${keyId}`);
    const key = await this.o.kms.decrypt(Buffer.from(row.wrappedKey, "base64"), dataKeyContext(parsed.orgId, parsed.version));
    if (key.length !== 32) throw new Error("Unwrapped data key has the wrong length");
    this.cache.set(keyId, { key, at: this.now() });
    return key;
  }
}

/** Re-wrap every stored data key under `newCmkId` (operator task; the data itself is not re-encrypted). */
export async function rewrapDataKey(kms: KmsApi, row: DataKeyRow, newCmkId: string): Promise<DataKeyRow> {
  const ctx = dataKeyContext(row.orgId, row.version);
  const plain = await kms.decrypt(Buffer.from(row.wrappedKey, "base64"), ctx);
  const wrapped = await kms.encrypt(newCmkId, plain, ctx);
  plain.fill(0);
  return { ...row, kmsKeyId: newCmkId, wrappedKey: wrapped.toString("base64") };
}

export async function createKeyProvider(config: AppConfig, database: Database, kms?: KmsApi): Promise<KeyProvider> {
  if (config.KEY_PROVIDER === "local") return new EnvKeyProvider(config.KZ_ENCRYPTION_KEY!);
  const api = kms ?? (await createAwsKmsApi({ region: config.AWS_REGION!, endpoint: config.KMS_ENDPOINT }));
  return new KmsKeyProvider({
    cmkId: config.KMS_KEY_ID!, kms: api, store: new PgDataKeyStore(database),
    legacy: config.KZ_ENCRYPTION_KEY ? new EnvKeyProvider(config.KZ_ENCRYPTION_KEY) : undefined,
    cacheSeconds: config.KMS_DATA_KEY_CACHE_SECONDS,
  });
}
