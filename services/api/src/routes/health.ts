import type { FastifyInstance } from "fastify";
import { sql } from "drizzle-orm";

export async function healthRoutes(app: FastifyInstance) {
  app.get("/healthz", async () => ({ ok: true, service: "api" }));
  app.get("/readyz", async (_req, reply) => {
    const [db, redis] = await Promise.all([
      app.kz.database.db.execute(sql`select 1`).then(() => true).catch(() => false),
      app.kz.enqueuer.ping(),
    ]);
    const ok = db && redis;
    reply.status(ok ? 200 : 503);
    return { ok, checks: { database: db, redis } };
  });
}
