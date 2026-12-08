/**
 * Operator CLI for the KMS key provider (ARCHITECTURE.md §32). Runs with the OWNER connection (DATABASE_URL).
 *
 *   tsx src/db/keys.ts status
 *   tsx src/db/keys.ts rotate  <orgId|--all>        new data key version for the org(s); old versions stay readable
 *   tsx src/db/keys.ts rewrap                       re-wrap stored data keys under the current KMS_KEY_ID (after a CMK change)
 *   tsx src/db/keys.ts reencrypt [--dry-run] [--org <id>]  move credentials sealed with the local key (env-v1) or an old version to the org's current KMS key
 *
 * Sealed trail content is NOT re-encrypted: its ciphertext digest is part of the hash chain, so it keeps decrypting
 * with the legacy key (KZ_ENCRYPTION_KEY) until the retention window purges it.
 */
import postgres from "postgres";
import { pathToFileURL } from "node:url";
import { loadConfig, type AppConfig } from "../config.js";
import { createDatabase } from "./client.js";
import { createAwsKmsApi, KmsKeyProvider, PgDataKeyStore, rewrapDataKey, type DataKeyRow, type KmsApi } from "../lib/key-provider.js";
import { credentialAad, EnvKeyProvider, Vault } from "../lib/vault.js";

export interface KeysDeps { config: AppConfig; kms?: KmsApi; log?: (m: string) => void }

export async function runKeys(argv: string[], deps: KeysDeps): Promise<number> {
  const { config } = deps;
  const log = deps.log ?? ((m: string) => console.log(m));
  const [cmd, arg] = argv;
  if (config.KEY_PROVIDER !== "kms") { log("KEY_PROVIDER is not kms; nothing to do"); return 1; }
  const kms = deps.kms ?? (await createAwsKmsApi({ region: config.AWS_REGION!, endpoint: config.KMS_ENDPOINT }));
  const sql = postgres(config.DATABASE_URL, { max: 2, onnotice: () => {} });
  const database = createDatabase(config.DATABASE_URL, { max: 2 });
  const provider = new KmsKeyProvider({
    cmkId: config.KMS_KEY_ID!, kms, store: new PgDataKeyStore(database),
    legacy: config.KZ_ENCRYPTION_KEY ? new EnvKeyProvider(config.KZ_ENCRYPTION_KEY) : undefined, cacheSeconds: 0,
  });
  try {
    if (cmd === "status") {
      const rows = await sql<{ org_id: string; versions: number; latest: number }[]>`select org_id, count(*)::int as versions, max(version)::int as latest from org_data_keys group by org_id order by org_id`;
      const legacy = await sql<{ n: number }[]>`select count(*)::int as n from credentials where key_id !~ '^kms:'`;
      const trail = await sql<{ n: number }[]>`select count(*)::int as n from agent_trail where key_id is not null and key_id !~ '^kms:'`;
      log(`orgs with data keys: ${rows.length}`);
      log(`credentials still on a non-KMS key: ${legacy[0]!.n}`);
      log(`sealed trail rows on a non-KMS key: ${trail[0]!.n} (decrypt with the legacy key; not re-encryptable)`);
      return 0;
    }
    if (cmd === "rotate") {
      const orgs = arg === "--all" ? (await sql<{ id: string }[]>`select id from orgs`).map((r) => r.id) : arg ? [arg] : [];
      if (orgs.length === 0) { log("usage: rotate <orgId|--all>"); return 2; }
      for (const o of orgs) log(`${o} -> ${await provider.rotate(o)}`);
      return 0;
    }
    if (cmd === "rewrap") {
      const rows = await sql<{ org_id: string; version: number; kms_key_id: string; wrapped_key: string }[]>`select org_id, version, kms_key_id, wrapped_key from org_data_keys where kms_key_id <> ${config.KMS_KEY_ID!}`;
      for (const r of rows) {
        const next = await rewrapDataKey(kms, { orgId: r.org_id, version: r.version, kmsKeyId: r.kms_key_id, wrappedKey: r.wrapped_key } as DataKeyRow, config.KMS_KEY_ID!);
        await sql`update org_data_keys set kms_key_id = ${next.kmsKeyId}, wrapped_key = ${next.wrappedKey} where org_id = ${r.org_id} and version = ${r.version}`;
      }
      log(`re-wrapped ${rows.length} data key(s)`);
      return 0;
    }
    if (cmd === "reencrypt") {
      const dry = argv.includes("--dry-run");
      const vault = new Vault(provider);
      const orgIdx = argv.indexOf("--org");
      const onlyOrg = orgIdx >= 0 ? argv[orgIdx + 1] : undefined;
      const rows = await sql<{ id: string; org_id: string; ciphertext: string; iv: string; tag: string; key_id: string }[]>`select id, org_id, ciphertext, iv, tag, key_id from credentials ${onlyOrg ? sql`where org_id = ${onlyOrg}` : sql``}`;
      let moved = 0, failed = 0;
      for (const r of rows) {
        try {
          const current = await provider.keyIdFor(r.org_id);
          if (r.key_id === current) continue;
          const aad = credentialAad(r.org_id, r.id);
          const plain = await vault.decrypt({ ciphertext: r.ciphertext, iv: r.iv, tag: r.tag, keyId: r.key_id }, aad);
          if (!dry) {
            const s = await vault.encrypt(plain, aad, r.org_id);
            await sql`update credentials set ciphertext = ${s.ciphertext}, iv = ${s.iv}, tag = ${s.tag}, key_id = ${s.keyId} where id = ${r.id} and key_id = ${r.key_id}`;
          }
          moved++;
        } catch (e) {
          failed++;
          log(`credential ${r.id} (org ${r.org_id}, key ${r.key_id}) could not be re-encrypted: ${e instanceof Error ? e.message : "error"}`);
        }
      }
      log(`${dry ? "would re-encrypt" : "re-encrypted"} ${moved} credential(s), ${failed} failed`);
      return failed ? 1 : 0;
    }
    log("usage: status | rotate <orgId|--all> | rewrap | reencrypt [--dry-run] [--org <id>]");
    return 2;
  } finally {
    await database.close();
    await sql.end({ timeout: 5 });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runKeys(process.argv.slice(2), { config: loadConfig() }).then((c) => process.exit(c), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
