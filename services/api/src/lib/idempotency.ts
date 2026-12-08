import type { FastifyReply, FastifyRequest } from "fastify";
import { sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { AppError } from "./errors.js";

export const IDEMPOTENCY_KEY_HEADER = "x-kz-idempotency-key";

/**
 * Replay-safe create for public routes: with `x-kz-idempotency-key`, the first successful response
 * for (route, scope, key) is stored for 24h (idempotency_keys) and returned verbatim to retries.
 * `scope` (org + user) keeps one caller from ever reading another caller's stored response.
 */
export async function withIdempotency<T>(database: Database, req: FastifyRequest, reply: FastifyReply, scope: string, fn: () => Promise<T>): Promise<T> {
  const h = req.headers[IDEMPOTENCY_KEY_HEADER];
  const key = Array.isArray(h) ? h[0] : h;
  if (!key) return fn();
  if (key.length > 200) throw new AppError(400, "bad_request", "Idempotency key too long");
  const route = `${req.method} ${req.routeOptions.url} ${scope}`;
  const [hit] = await database.db.execute<{ status_code: number; response: T }>(sql`
    select status_code, response from idempotency_keys where route = ${route} and key = ${key} and created_at > now() - interval '24 hours'`);
  if (hit) {
    reply.status(hit.status_code).header("x-kz-idempotent-replay", "true");
    if (req.audit) req.audit.skip = true; else req.audit = { skip: true };
    return hit.response;
  }
  const result = await fn();
  const status = reply.statusCode || 200;
  if (status < 400) {
    await database.db.execute(sql`insert into idempotency_keys (route, key, status_code, response)
      values (${route}, ${key}, ${status}, ${JSON.stringify(result ?? null)}::jsonb)
      on conflict (route, key) do update set status_code = excluded.status_code, response = excluded.response, created_at = now()
      where idempotency_keys.created_at <= now() - interval '24 hours'`);
  }
  return result;
}
