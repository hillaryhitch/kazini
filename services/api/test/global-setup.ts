import postgres from "postgres";
import { migrate } from "../src/db/migrate.js";

export default async function setup() {
  const url = process.env.DATABASE_URL!;
  if (!/kazini_test/.test(url)) throw new Error(`Refusing to reset non-test database: ${url}`);
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  await sql.unsafe("drop schema if exists public cascade; create schema public; grant usage on schema public to public;");
  await sql.end();
  await migrate(url, { log: () => {} });
}
