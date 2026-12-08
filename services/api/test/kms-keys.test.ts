import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { createOrg, loggedIn, ownerDb } from "./helpers.js";
import { credentials, orgDataKeys } from "../src/db/schema.js";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { AwsKmsApi, createKeyProvider, KmsKeyProvider, PgDataKeyStore, rewrapDataKey, type KmsCommands } from "../src/lib/key-provider.js";
import { credentialAad, EnvKeyProvider, Vault } from "../src/lib/vault.js";
import { runKeys } from "../src/db/keys.js";
import { buildApp } from "../src/app.js";
import { MemoryEnqueuer } from "../src/lib/queue.js";
import { FakeConnectors } from "./helpers.js";

/** A fake of the AWS SDK KMS client: real AES-GCM wrapping under per-CMK keys, encryption context enforced as AAD. */
class GenerateDataKeyCommand { constructor(public input: any) {} }
class DecryptCommand { constructor(public input: any) {} }
class EncryptCommand { constructor(public input: any) {} }
const commands: KmsCommands = { GenerateDataKeyCommand, DecryptCommand, EncryptCommand };

class FakeKmsClient {
  cmks = new Map<string, Buffer>();
  calls = { generate: 0, decrypt: 0, encrypt: 0 };
  constructor(...ids: string[]) { for (const id of ids) this.cmks.set(id, randomBytes(32)); }
  private ctx = (c: Record<string, string>) => Buffer.from(JSON.stringify(Object.entries(c ?? {}).sort()));
  private wrap(cmk: string, plain: Buffer, c: Record<string, string>) {
    const key = this.cmks.get(cmk); if (!key) throw new Error(`NotFoundException: ${cmk}`);
    const iv = randomBytes(12); const ci = createCipheriv("aes-256-gcm", key, iv); ci.setAAD(this.ctx(c));
    const ct = Buffer.concat([ci.update(plain), ci.final()]);
    return Buffer.concat([Buffer.from(cmk.padEnd(36, " ")), iv, ci.getAuthTag(), ct]);
  }
  async send(cmd: any) {
    if (cmd instanceof GenerateDataKeyCommand) {
      this.calls.generate++;
      const plain = randomBytes(32);
      return { Plaintext: new Uint8Array(plain), CiphertextBlob: new Uint8Array(this.wrap(cmd.input.KeyId, plain, cmd.input.EncryptionContext)), KeyId: cmd.input.KeyId };
    }
    if (cmd instanceof EncryptCommand) { this.calls.encrypt++; return { CiphertextBlob: new Uint8Array(this.wrap(cmd.input.KeyId, Buffer.from(cmd.input.Plaintext), cmd.input.EncryptionContext)) }; }
    if (cmd instanceof DecryptCommand) {
      this.calls.decrypt++;
      const b = Buffer.from(cmd.input.CiphertextBlob);
      const cmk = b.subarray(0, 36).toString().trim(); const key = this.cmks.get(cmk); if (!key) throw new Error(`NotFoundException: ${cmk}`);
      const d = createDecipheriv("aes-256-gcm", key, b.subarray(36, 48)); d.setAAD(this.ctx(cmd.input.EncryptionContext)); d.setAuthTag(b.subarray(48, 64));
      try { return { Plaintext: new Uint8Array(Buffer.concat([d.update(b.subarray(64)), d.final()])), KeyId: cmk }; }
      catch { throw new Error("InvalidCiphertextException"); }
    }
    throw new Error("unsupported command");
  }
}

const db = createDatabase(process.env.DATABASE_URL!, { max: 2 });
afterAll(async () => { await db.close(); });
const mk = (fake: FakeKmsClient, extra: Partial<ConstructorParameters<typeof KmsKeyProvider>[0]> = {}) =>
  new KmsKeyProvider({ cmkId: "cmk-a", kms: new AwsKmsApi(fake, commands), store: new PgDataKeyStore(db), cacheSeconds: 300, ...extra });

describe("KMS key provider (fake KMS client)", () => {
  it("gives every org its own wrapped data key; plaintext keys are never stored", async () => {
    const fake = new FakeKmsClient("cmk-a");
    const vault = new Vault(mk(fake));
    const [o1, o2] = [await createOrg(), await createOrg()];
    const s1 = await vault.encrypt("secret-1", credentialAad(o1.id, "c1"), o1.id);
    const s2 = await vault.encrypt("secret-1", credentialAad(o2.id, "c1"), o2.id);
    expect(s1.keyId).toBe(`kms:${o1.id}:1`);
    expect(s2.keyId).toBe(`kms:${o2.id}:1`);
    expect(await vault.decrypt(s1, credentialAad(o1.id, "c1"))).toBe("secret-1");
    const rows = await ownerDb.select().from(orgDataKeys).where(eq(orgDataKeys.orgId, o1.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kmsKeyId).toBe("cmk-a");
    const k1 = await mk(fake).getKey(s1.keyId); const k2 = await mk(fake).getKey(s2.keyId);
    expect(k1.equals(k2)).toBe(false);
    expect(rows[0]!.wrappedKey).not.toContain(k1.toString("base64"));
    // one org's ciphertext cannot be opened with the other org's key id
    await expect(vault.decrypt({ ...s1, keyId: s2.keyId }, credentialAad(o1.id, "c1"))).rejects.toThrow();
    // encrypting without an org is refused (no global key in KMS mode)
    await expect(vault.encrypt("x", "aad")).rejects.toThrow(/org id/);
  });

  it("a wrapped key copied to another org cannot be unwrapped (encryption context binds org and version)", async () => {
    const fake = new FakeKmsClient("cmk-a");
    const p = mk(fake); const vault = new Vault(p);
    const [o1, o2] = [await createOrg(), await createOrg()];
    await vault.encrypt("a", "aad", o1.id);
    const [row] = await ownerDb.select().from(orgDataKeys).where(eq(orgDataKeys.orgId, o1.id));
    await ownerDb.insert(orgDataKeys).values({ orgId: o2.id, version: 1, kmsKeyId: "cmk-a", wrappedKey: row!.wrappedKey });
    await expect(mk(fake).getKey(`kms:${o2.id}:1`)).rejects.toThrow(/InvalidCiphertext/);
  });

  it("caches unwrapped keys, then asks KMS again after the cache window", async () => {
    const fake = new FakeKmsClient("cmk-a"); let t = 1_000_000;
    const o = await createOrg();
    const writer = new Vault(mk(fake)); const s = await writer.encrypt("v", "aad", o.id);
    const reader = mk(fake, { now: () => t, cacheSeconds: 60 });
    const before = fake.calls.decrypt;
    await reader.getKey(s.keyId); await reader.getKey(s.keyId);
    expect(fake.calls.decrypt - before).toBe(1);
    t += 61_000; await reader.getKey(s.keyId);
    expect(fake.calls.decrypt - before).toBe(2);
  });

  it("rotates an org's key: new writes use the new version, old ciphertext still decrypts", async () => {
    const fake = new FakeKmsClient("cmk-a"); const p = mk(fake, { cacheSeconds: 0 }); const vault = new Vault(p);
    const o = await createOrg();
    const old = await vault.encrypt("old", "aad", o.id);
    expect(await p.rotate(o.id)).toBe(`kms:${o.id}:2`);
    const fresh = await vault.encrypt("new", "aad", o.id);
    expect(fresh.keyId).toBe(`kms:${o.id}:2`);
    expect(await vault.decrypt(old, "aad")).toBe("old");
    expect(await vault.decrypt(fresh, "aad")).toBe("new");
  });

  it("re-wraps data keys under a new CMK without touching the ciphertext", async () => {
    const fake = new FakeKmsClient("cmk-a", "cmk-b"); const vault = new Vault(mk(fake, { cacheSeconds: 0 }));
    const o = await createOrg(); const kms = new AwsKmsApi(fake, commands);
    const s = await vault.encrypt("keep me", "aad", o.id);
    const [row] = await ownerDb.select().from(orgDataKeys).where(eq(orgDataKeys.orgId, o.id));
    const next = await rewrapDataKey(kms, row!, "cmk-b");
    await ownerDb.update(orgDataKeys).set({ kmsKeyId: next.kmsKeyId, wrappedKey: next.wrappedKey }).where(eq(orgDataKeys.orgId, o.id));
    fake.cmks.delete("cmk-a"); // old CMK is gone: only the new wrapping works
    expect(await vault.decrypt(s, "aad")).toBe("keep me");
  });

  it("keeps decrypting rows written by the local provider (legacy env-v1 key) and the CLI moves credentials to KMS", async () => {
    const localKey = randomBytes(32).toString("base64"); const local = new EnvKeyProvider(localKey);
    const fake = new FakeKmsClient("cmk-a"); const o = await createOrg();
    const old = await new Vault(local).encrypt(JSON.stringify({ apiKey: "sk-legacy-1234567890" }), credentialAad(o.id, "00000000-0000-4000-8000-000000000001"));
    const vault = new Vault(mk(fake, { legacy: local, cacheSeconds: 0 }));
    expect(await vault.decrypt(old, credentialAad(o.id, "00000000-0000-4000-8000-000000000001"))).toContain("sk-legacy");

    const [cred] = await ownerDb.insert(credentials).values({ orgId: o.id, name: "Legacy", connector: "slack", type: "api_key", ciphertext: "", iv: "", tag: "", keyId: "env-v1", maskedHint: "••••" }).returning();
    const sealed = await new Vault(local).encrypt(JSON.stringify({ apiKey: "sk-legacy-abcdefghij" }), credentialAad(o.id, cred!.id));
    await ownerDb.update(credentials).set({ ciphertext: sealed.ciphertext, iv: sealed.iv, tag: sealed.tag, keyId: sealed.keyId }).where(eq(credentials.id, cred!.id));
    const config = loadConfig({ ...process.env, KEY_PROVIDER: "kms", KMS_KEY_ID: "cmk-a", AWS_REGION: "eu-west-1", KZ_ENCRYPTION_KEY: localKey });
    const logs: string[] = [];
    const kms = new AwsKmsApi(fake, commands);
    expect(await runKeys(["reencrypt", "--dry-run", "--org", o.id], { config, kms, log: (m) => logs.push(m) })).toBe(0);
    expect((await ownerDb.select().from(credentials).where(eq(credentials.id, cred!.id)))[0]!.keyId).toBe("env-v1");
    expect(await runKeys(["reencrypt", "--org", o.id], { config, kms, log: (m) => logs.push(m) })).toBe(0);
    const [after] = await ownerDb.select().from(credentials).where(eq(credentials.id, cred!.id));
    expect(after!.keyId).toBe(`kms:${o.id}:1`);
    expect(JSON.parse(await vault.decrypt({ ciphertext: after!.ciphertext, iv: after!.iv, tag: after!.tag, keyId: after!.keyId }, credentialAad(o.id, cred!.id))).apiKey).toBe("sk-legacy-abcdefghij");
    expect(logs.join("\n")).toMatch(/re-encrypted \d+ credential/);
    await ownerDb.delete(credentials).where(eq(credentials.id, cred!.id));
  });

  it("the whole API works with KEY_PROVIDER=kms: stored credential carries a kms key id and decrypts for the runtime", async () => {
    const fake = new FakeKmsClient("cmk-a");
    const config = loadConfig({ ...process.env, KEY_PROVIDER: "kms", KMS_KEY_ID: "cmk-a", AWS_REGION: "eu-west-1" });
    const vault = new Vault(await createKeyProvider(config, db, new AwsKmsApi(fake, commands)));
    const app = await buildApp({ config, logger: false, scheduler: false, services: { enqueuer: new MemoryEnqueuer(), connectors: new FakeConnectors(), vault } });
    await app.ready();
    try {
      const org = await createOrg(); const { c } = await loggedIn(app, org.id, "admin");
      const r = await c.post("/v1/credentials", { name: "OpenAI", connector: "openai-compatible", type: "api_key", data: { apiKey: "sk-live-KMS-SECRET-9876543210" } });
      expect(r.statusCode).toBe(201);
      const [row] = await ownerDb.select().from(credentials).where(eq(credentials.id, r.json().credential.id));
      expect(row!.keyId).toBe(`kms:${org.id}:1`);
      const dec = await app.inject({ method: "GET", url: `/internal/credentials/${row!.id}?orgId=${org.id}`, headers: { "x-kz-internal-token": config.KZ_INTERNAL_TOKEN } });
      expect(dec.statusCode).toBe(200);
      expect(dec.json().data.apiKey).toBe("sk-live-KMS-SECRET-9876543210");
    } finally { await app.close(); }
  });
});

describe("key provider configuration", () => {
  it("defaults to local and requires the key; kms requires KMS_KEY_ID and AWS_REGION", () => {
    const base = { ...process.env, KZ_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
    expect(loadConfig(base).KEY_PROVIDER).toBe("local");
    expect(() => loadConfig({ ...base, KZ_ENCRYPTION_KEY: "" })).toThrow(/KZ_ENCRYPTION_KEY is required/);
    expect(() => loadConfig({ ...base, KEY_PROVIDER: "kms" })).toThrow(/KMS_KEY_ID and AWS_REGION/);
    expect(loadConfig({ ...base, KEY_PROVIDER: "kms", KMS_KEY_ID: "alias/kazini", AWS_REGION: "eu-west-1", KZ_ENCRYPTION_KEY: "" }).KEY_PROVIDER).toBe("kms");
    expect(() => loadConfig({ ...base, KEY_PROVIDER: "hsm" })).toThrow();
  });
});
