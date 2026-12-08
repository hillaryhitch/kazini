/** Run artifacts: what agents save during a run (reports, market maps, simulation models, learning plans, lessons). */
import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { Uuid } from "@kazini/shared";
import { runArtifacts, runs } from "../db/schema.js";
import { requireOrg } from "../lib/auth.js";
import { notFound, parse } from "../lib/errors.js";

export const ARTIFACT_KINDS = ["report", "market-map", "comparison", "simulation", "learning-plan", "lesson", "quiz-result", "digest", "data"] as const;
export const InternalArtifact = z.object({
  kind: z.enum(ARTIFACT_KINDS), name: z.string().trim().min(1).max(200), content: z.string().min(1).max(512 * 1024),
});
type Row = typeof runArtifacts.$inferSelect;
export const artifactOut = (r: Row, withContent = true) => ({
  id: r.id, runId: r.runId, hireId: r.hireId, taskId: r.taskId, kind: r.kind, name: r.name, version: r.version,
  createdAt: r.createdAt.toISOString(), ...(withContent ? { content: r.content } : { size: r.content.length }),
});

export async function artifactRoutes(app: FastifyInstance) {
  const { database } = app.kz;
  const Id = z.object({ id: Uuid });

  app.get("/v1/runs/:id/artifacts", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(Id, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select().from(runArtifacts).where(and(eq(runArtifacts.orgId, a.orgId), eq(runArtifacts.runId, id))).orderBy(asc(runArtifacts.createdAt)).limit(50);
      return { items: rows.map((r) => artifactOut(r)) };
    });
  });

  app.get("/v1/hires/:id/artifacts", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(Id, req.params, "params");
    const q = parse(z.object({ kind: z.enum(ARTIFACT_KINDS).optional(), limit: z.coerce.number().int().min(1).max(100).default(30) }), req.query, "query");
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select().from(runArtifacts).where(and(eq(runArtifacts.orgId, a.orgId), eq(runArtifacts.hireId, id), q.kind ? eq(runArtifacts.kind, q.kind) : undefined))
        .orderBy(desc(runArtifacts.createdAt)).limit(q.limit);
      return { items: rows.map((r) => artifactOut(r)) };
    });
  });

  app.get("/v1/artifacts/:id", { config: { permission: "read" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(Id, req.params, "params");
    return database.withOrg(a.orgId, async (tx) => {
      const [r] = await tx.select().from(runArtifacts).where(and(eq(runArtifacts.orgId, a.orgId), eq(runArtifacts.id, id))).limit(1);
      if (!r) throw notFound("Artifact");
      return { artifact: artifactOut(r) };
    });
  });
}

/** Insert used by the internal route: version = previous versions of the same name for the hire + 1. */
export async function saveArtifact(tx: Parameters<Parameters<ReturnType<typeof import("../db/client.js").createDatabase>["withOrg"]>[1]>[0], orgId: string, runId: string, body: z.infer<typeof InternalArtifact>) {
  const [run] = await tx.select({ id: runs.id, refId: runs.refId, kind: runs.kind, taskId: runs.taskId }).from(runs).where(and(eq(runs.orgId, orgId), eq(runs.id, runId))).limit(1);
  if (!run) throw notFound("Run");
  const hireId = run.kind === "agent" ? run.refId : null;
  const [{ n } = { n: 0 }] = await tx.select({ n: sql<number>`count(*)::int` }).from(runArtifacts)
    .where(and(eq(runArtifacts.orgId, orgId), eq(runArtifacts.name, body.name), hireId ? eq(runArtifacts.hireId, hireId) : eq(runArtifacts.runId, runId)));
  const [row] = await tx.insert(runArtifacts).values({ orgId, runId, hireId, taskId: run.taskId, kind: body.kind, name: body.name, version: n + 1, content: body.content }).returning();
  return row!;
}
