import postgres from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import { Uuid } from "@kazini/shared";
import * as schema from "./schema.js";

export type Db = PostgresJsDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** Either the root db or a transaction. */
export type Executor = Db | Tx;

export interface Database {
  db: Db;
  client: postgres.Sql;
  /**
   * Run `fn` in a transaction bound to a tenant: `set_config('app.org_id', orgId, true)` makes the
   * setting transaction-local, so RLS policies only expose that org's rows. Every tenant query MUST
   * go through here (and app code still filters by org_id as defence in depth).
   */
  withOrg<T>(orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function createDatabase(url: string, opts: { max?: number } = {}): Database {
  const client = postgres(url, {
    max: opts.max ?? 10,
    idle_timeout: 30,
    connect_timeout: 10,
    onnotice: () => {},
    connection: { application_name: "kazini-api" },
  });
  const db = drizzle(client, { schema });
  return {
    db,
    client,
    async withOrg<T>(orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
      if (!Uuid.safeParse(orgId).success) throw new Error("withOrg: invalid org id");
      return db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.org_id', ${orgId}, true)`);
        return fn(tx);
      });
    },
    async close() {
      await client.end({ timeout: 5 });
    },
  };
}
