/**
 * Minimal SQL migration runner. Applies migrations/*.sql in lexical order using the OWNER connection
 * (DATABASE_URL), each in its own transaction, recording applied files in `_migrations`.
 * Also (re)sets the kazini_app password from KZ_APP_DB_PASSWORD when provided.
 */
import postgres from "postgres";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig } from "../config.js";

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../migrations");

export async function migrate(databaseUrl: string, opts: { appPassword?: string; log?: (m: string) => void } = {}): Promise<string[]> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  const applied: string[] = [];
  try {
    await sql`create table if not exists _migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now())`;
    await sql`revoke all on _migrations from public`;
    // Serialise concurrent runners.
    await sql`select pg_advisory_lock(424242)`;
    const done = new Map((await sql<{ name: string; checksum: string }[]>`select name, checksum from _migrations`).map((r) => [r.name, r.checksum]));
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      const body = await readFile(join(MIGRATIONS_DIR, file), "utf8");
      const checksum = createHash("sha256").update(body).digest("hex");
      const prev = done.get(file);
      if (prev) {
        if (prev !== checksum) log(`warning: migration ${file} changed after being applied (checksum mismatch)`);
        continue;
      }
      await sql.begin(async (tx) => {
        await tx.unsafe(body);
        await tx`insert into _migrations (name, checksum) values (${file}, ${checksum})`;
      });
      applied.push(file);
      log(`applied ${file}`);
    }
    if (opts.appPassword) {
      // Identifiers/literals cannot be parameterised in ALTER ROLE; escape the literal safely.
      const lit = "'" + opts.appPassword.replace(/'/g, "''") + "'";
      await sql.unsafe(`alter role kazini_app password ${lit}`);
    }
    await sql`select pg_advisory_unlock(424242)`;
    if (applied.length === 0) log("migrations: up to date");
    return applied;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const config = loadConfig();
  migrate(config.DATABASE_URL, { appPassword: config.KZ_APP_DB_PASSWORD })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
