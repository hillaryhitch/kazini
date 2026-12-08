/**
 * Agent import (ARCHITECTURE §27): wrap an agent that runs elsewhere as a catalogue template.
 * Flow: create draft (source + credential) -> test connection -> configure -> publish.
 * Imported agents are untrusted: secrets stay in the vault bound to the source host, runs go
 * through the normal run pipeline and the runtime screens what comes back.
 */
import type { FastifyInstance } from "fastify";
import { and, desc, eq, sql } from "drizzle-orm";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { AgentCategory, Uuid } from "@kazini/shared";
import type { Tx } from "../db/client.js";
import { agentTemplates, credentials, hires, type ImportSourceRecord } from "../db/schema.js";
import { requireOrg } from "../lib/auth.js";
import { badRequest, conflict, notFound, parse } from "../lib/errors.js";
import { templateOut, importHost } from "../lib/serialize.js";
import { credentialAad, maskSecret } from "../lib/vault.js";
import { writeAudit } from "../lib/audit.js";

const IdParam = z.object({ id: Uuid });

const Url = z.string().trim().url().max(2000).refine((u) => /^https?:\/\//i.test(u), "must be http(s)").refine((u) => { const x = new URL(u); return !x.username && !x.password; }, "must not contain credentials");
const ARN = z.string().regex(/^arn:aws:bedrock-agentcore:[a-z0-9-]+:\d{12}:runtime\/[A-Za-z0-9_-]{1,100}$/, "expected arn:aws:bedrock-agentcore:<region>:<account>:runtime/<id>");
const Engine = z.string().regex(/^projects\/[a-z][a-z0-9-]{4,60}\/locations\/(?:global|us|eu)\/collections\/[a-z0-9_-]{1,60}\/engines\/[A-Za-z0-9_-]{1,100}$/, "expected projects/<p>/locations/<global|us|eu>/collections/<c>/engines/<id>");
const Resource = z.string().regex(/^projects\/[a-z][a-z0-9-]{4,60}\/locations\/[a-z0-9-]{3,30}\/reasoningEngines\/\d{1,30}$/, "expected projects/<p>/locations/<l>/reasoningEngines/<id>");

export const ImportSource = z.discriminatedUnion("type", [
  z.object({ type: z.literal("a2a"), cardUrl: Url }).strict(),
  z.object({ type: z.literal("mcp"), url: Url, toolName: z.string().max(120).optional(), argumentKey: z.string().max(120).optional() }).strict(),
  z.object({ type: z.literal("openai"), baseUrl: Url, model: z.string().min(1).max(200), systemPrompt: z.string().max(20_000).optional() }).strict(),
  z.object({ type: z.literal("webhook"), url: Url }).strict(),
  z.object({ type: z.literal("agentcore"), agentRuntimeArn: ARN, qualifier: z.string().max(64).optional(), payloadKey: z.string().max(60).optional() }).strict(),
  z.object({ type: z.literal("copilot-studio") }).strict(),
  z.object({ type: z.literal("vertex"), resource: Resource, classMethod: z.string().max(60).optional(), inputKey: z.string().max(60).optional() }).strict(),
  z.object({ type: z.literal("agentspace"), engine: Engine, agentId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).optional() }).strict(),
]);
type ImportSourceT = z.infer<typeof ImportSource>;

const CONNECTOR: Record<ImportSourceT["type"], string> = {
  a2a: "agent-a2a", mcp: "agent-mcp", openai: "agent-openai", webhook: "agent-webhook", agentcore: "agent-agentcore", "copilot-studio": "agent-copilot-studio", vertex: "agent-vertex", agentspace: "agent-agentspace",
};
const CRED_FIELDS: Record<ImportSourceT["type"], string[]> = {
  a2a: ["token", "headerName", "allowedHosts"], mcp: ["token", "headerName", "allowedHosts"], openai: ["token", "headerName", "allowedHosts"], webhook: ["token", "headerName", "signingSecret", "allowedHosts"],
  agentcore: ["accessKeyId", "secretAccessKey", "sessionToken"], "copilot-studio": ["tokenEndpoint", "directLineSecret", "directLineBase"], vertex: ["serviceAccountJson", "accessToken"], agentspace: ["serviceAccountJson", "accessToken"],
};
const CRED_REQUIRED: Partial<Record<ImportSourceT["type"], string[][]>> = {
  agentcore: [["accessKeyId"], ["secretAccessKey"]], "copilot-studio": [["tokenEndpoint", "directLineSecret"]], vertex: [["serviceAccountJson", "accessToken"]], agentspace: [["serviceAccountJson", "accessToken"]],
};
const Credential = z.record(z.string(), z.string().max(16_000));

// Zod 4 applies .default() inside .partial() too, so PATCH uses the default-free shape (a PATCH must only touch what it names).
const ConfigureShape = z.object({
  name: z.string().trim().min(2).max(80), title: z.string().trim().min(2).max(120), summary: z.string().max(2000),
  skills: z.array(z.string().trim().min(1).max(60)).max(40), hourlyRateKes: z.number().min(0).max(100_000),
  risk: z.enum(["low", "high"]), dataAccess: z.array(z.enum(["memory"])).max(1), category: AgentCategory,
});
const Configure = ConfigureShape.extend({
  summary: ConfigureShape.shape.summary.default(""), skills: ConfigureShape.shape.skills.default([]), hourlyRateKes: ConfigureShape.shape.hourlyRateKes.default(0),
  risk: ConfigureShape.shape.risk.default("high"), dataAccess: ConfigureShape.shape.dataAccess.default([]), category: ConfigureShape.shape.category.default("operations"),
});

const Manifest = Configure.partial({ title: true, name: true }).extend({ source: ImportSource, credential: Credential.optional() }).strict();

function sourceHosts(src: ImportSourceT): string[] {
  const out: string[] = [];
  for (const k of ["cardUrl", "url", "baseUrl"] as const) {
    const v = (src as Record<string, unknown>)[k];
    if (typeof v === "string") out.push(new URL(v).hostname.toLowerCase());
  }
  return out;
}

/** Keep only fields the source type understands; bind HTTP credentials to the source host. */
function credentialData(src: ImportSourceT, raw: Record<string, string>): Record<string, string> {
  const allowed = new Set(CRED_FIELDS[src.type]);
  const data: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!allowed.has(k)) throw badRequest(`Credential field "${k}" is not used by ${src.type} agents`);
    if (v.trim()) data[k] = v.trim();
  }
  for (const group of CRED_REQUIRED[src.type] ?? []) {
    if (!group.some((k) => data[k])) throw badRequest(`Credential needs ${group.join(" or ")}`);
  }
  if (data.token && !data.allowedHosts) data.allowedHosts = [...new Set(sourceHosts(src))].join(",");
  return data;
}

const testInput = (src: ImportSourceT): Record<string, unknown> => {
  switch (src.type) {
    case "a2a": return { cardUrl: src.cardUrl };
    case "mcp": return { url: src.url };
    case "openai": return { baseUrl: src.baseUrl };
    case "webhook": return { url: src.url };
    case "agentcore": return { agentRuntimeArn: src.agentRuntimeArn };
    case "copilot-studio": return {};
    case "vertex": return { resource: src.resource };
    case "agentspace": return { engine: src.engine, ...(src.agentId ? { agentId: src.agentId } : {}) };
  }
};

export function importOut(t: typeof agentTemplates.$inferSelect, hireCount = 0, cred?: { id: string; name: string; hint: string | null } | null) {
  const src = t.importSource;
  return {
    ...templateOut(t),
    source: src ? { type: src.type, config: src.config, test: src.test ?? null, host: importHost(src.config) } : null,
    credential: cred ?? null, hires: hireCount,
  };
}

export async function agentImportRoutes(app: FastifyInstance) {
  const { database, connectors, vault } = app.kz;

  async function load(tx: Tx, orgId: string, id: string) {
    const [t] = await tx.select().from(agentTemplates).where(and(eq(agentTemplates.id, id), eq(agentTemplates.orgId, orgId), eq(agentTemplates.kind, "imported"))).limit(1);
    if (!t) throw notFound("Imported agent");
    return t;
  }

  async function saveCredential(tx: Tx, orgId: string, userId: string, src: ImportSourceT, name: string, data: Record<string, string>) {
    const id = crypto.randomUUID();
    const sealed = await vault.encrypt(JSON.stringify(data), credentialAad(orgId, id), orgId);
    await tx.insert(credentials).values({
      id, orgId, name: `${name} (import)`, connector: CONNECTOR[src.type], type: "custom", scope: "org",
      ciphertext: sealed.ciphertext, iv: sealed.iv, tag: sealed.tag, keyId: sealed.keyId, maskedHint: maskSecret(data), createdBy: userId,
    });
    return id;
  }

  async function createDraft(orgId: string, userId: string, src: ImportSourceT, cfg: Partial<z.infer<typeof Configure>>, credRaw: Record<string, string>) {
    const data = credentialData(src, credRaw);
    const { type, ...config } = src;
    const base = (cfg.name ?? `Imported ${type} agent`).trim();
    const slug = `${base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "imported"}-${crypto.randomUUID().slice(0, 6)}`;
    return database.withOrg(orgId, async (tx) => {
      const credentialId = Object.keys(data).length ? await saveCredential(tx, orgId, userId, src, base, data) : null;
      const [row] = await tx.insert(agentTemplates).values({
        orgId, slug, name: base, title: cfg.title ?? "Imported agent", summary: cfg.summary ?? "", skills: cfg.skills ?? [],
        systemPrompt: `Imported ${type} agent: the task is forwarded to an external agent and its reply is screened before use.`,
        defaultTools: [], hourlyRateKes: cfg.hourlyRateKes ?? 0, model: "imported", category: cfg.category ?? "operations", features: ["imported"],
        published: false, kind: "imported", importSource: { type, config, test: null } as ImportSourceRecord, importCredentialId: credentialId,
        risk: cfg.risk ?? "high", dataAccess: cfg.dataAccess ?? [],
      }).returning();
      return row!;
    });
  }

  const credInfo = async (tx: Tx, orgId: string, id: string | null) => {
    if (!id) return null;
    const [c] = await tx.select({ id: credentials.id, name: credentials.name, hint: credentials.maskedHint }).from(credentials).where(and(eq(credentials.orgId, orgId), eq(credentials.id, id))).limit(1);
    return c ?? null;
  };

  app.get("/v1/imports", { config: { permission: "catalog.manage" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select().from(agentTemplates).where(and(eq(agentTemplates.orgId, a.orgId), eq(agentTemplates.kind, "imported"))).orderBy(desc(agentTemplates.createdAt));
      const counts = await tx.execute<{ template_id: string; n: number }>(sql`select template_id, count(*)::int n from hires where org_id = ${a.orgId} group by template_id`);
      const byT = new Map(counts.map((c) => [c.template_id, Number(c.n)]));
      const items = [];
      for (const t of rows) items.push(importOut(t, byT.get(t.id) ?? 0, await credInfo(tx, a.orgId, t.importCredentialId)));
      return { items, nextCursor: null };
    });
  });

  app.post("/v1/imports", { config: { permission: "catalog.manage", action: "imports.create" } }, async (req, reply) => {
    const a = requireOrg(req);
    const body = parse(z.object({ source: ImportSource, credential: Credential.optional(), name: z.string().trim().min(2).max(80).optional() }).strict(), req.body);
    const t = await createDraft(a.orgId, a.userId, body.source, { name: body.name }, body.credential ?? {});
    req.audit = { targetType: "agent_template", targetId: t.id, data: { type: body.source.type, via: "form" } };
    reply.status(201);
    return { import: importOut(t, 0, await database.withOrg(a.orgId, (tx) => credInfo(tx, a.orgId, t.importCredentialId))) };
  });

  app.post("/v1/imports/manifest", { config: { permission: "catalog.manage", action: "imports.create" } }, async (req, reply) => {
    const a = requireOrg(req);
    const body = parse(z.object({ manifest: z.string().min(2).max(100_000), credential: Credential.optional() }).strict(), req.body);
    let doc: unknown;
    try {
      doc = body.manifest.trim().startsWith("{") ? JSON.parse(body.manifest) : parseYaml(body.manifest);
    } catch (e) {
      throw badRequest(`Manifest is not valid JSON or YAML: ${(e as Error).message.split("\n")[0]!.slice(0, 200)}`);
    }
    const m = parse(Manifest, doc, "body");
    const t = await createDraft(a.orgId, a.userId, m.source, { name: m.name, title: m.title, summary: m.summary, skills: m.skills, hourlyRateKes: m.hourlyRateKes, risk: m.risk, dataAccess: m.dataAccess, category: m.category }, { ...(m.credential ?? {}), ...(body.credential ?? {}) });
    req.audit = { targetType: "agent_template", targetId: t.id, data: { type: m.source.type, via: "manifest" } };
    reply.status(201);
    return { import: importOut(t, 0, await database.withOrg(a.orgId, (tx) => credInfo(tx, a.orgId, t.importCredentialId))) };
  });

  app.post("/v1/imports/:id/test", { config: { permission: "catalog.manage", action: "imports.test" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const { t, data } = await database.withOrg(a.orgId, async (tx) => {
      const t = await load(tx, a.orgId, id);
      let data: Record<string, string> | undefined;
      if (t.importCredentialId) {
        const [c] = await tx.select().from(credentials).where(and(eq(credentials.orgId, a.orgId), eq(credentials.id, t.importCredentialId))).limit(1);
        if (c) {
          data = JSON.parse(await vault.decrypt({ ciphertext: c.ciphertext, iv: c.iv, tag: c.tag, keyId: c.keyId }, credentialAad(a.orgId, c.id))) as Record<string, string>;
          await writeAudit(tx, { orgId: a.orgId, action: "credentials.decrypt", targetType: "credential", targetId: c.id, ip: req.ip, data: { connector: c.connector, via: "import-test" } });
        }
      }
      return { t, data };
    });
    const src = t.importSource!;
    const res = await connectors.execute({
      orgId: a.orgId, connector: CONNECTOR[src.type], action: "describe", input: testInput({ type: src.type, ...src.config } as ImportSourceT),
      ...(data ? { credential: { type: "custom", data } } : {}),
    });
    const described = res.ok && res.output && typeof res.output === "object" ? (res.output as NonNullable<NonNullable<ImportSourceRecord["test"]>["described"]>) : undefined;
    const test = { at: new Date().toISOString(), ok: res.ok, ...(res.ok ? { described: described && { protocol: String(described.protocol), name: String(described.name).slice(0, 120), description: String(described.description ?? "").slice(0, 600), skills: (described.skills ?? []).slice(0, 30).map(String), details: described.details ?? {} } } : { error: String(res.error ?? "Test failed").slice(0, 400) }) };
    await database.withOrg(a.orgId, (tx) => tx.update(agentTemplates).set({ importSource: { ...src, test } }).where(and(eq(agentTemplates.orgId, a.orgId), eq(agentTemplates.id, id))));
    req.audit = { targetType: "agent_template", targetId: id, data: { ok: res.ok, type: src.type } };
    return { test };
  });

  app.patch("/v1/imports/:id", { config: { permission: "catalog.manage", action: "imports.update" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const body = parse(ConfigureShape.partial().extend({ source: ImportSource.optional(), credential: Credential.optional() }).strict(), req.body);
    const out = await database.withOrg(a.orgId, async (tx) => {
      const t = await load(tx, a.orgId, id);
      const set: Partial<typeof agentTemplates.$inferInsert> = {};
      for (const k of ["name", "title", "summary", "skills", "hourlyRateKes", "risk", "dataAccess", "category"] as const) if (body[k] !== undefined) (set as Record<string, unknown>)[k] = body[k];
      const type = t.importSource!.type;
      if (body.source) {
        if (body.source.type !== type) throw badRequest("The source type cannot be changed; import a new agent instead");
        const { type: _t, ...config } = body.source;
        // A changed source needs a new test, and the agent leaves the catalogue until it passes again.
        set.importSource = { type, config, test: null };
        set.published = false;
      }
      if (body.credential) {
        const src = (body.source ?? { type, ...t.importSource!.config }) as ImportSourceT;
        const data = credentialData(src, body.credential);
        if (t.importCredentialId) await tx.delete(credentials).where(and(eq(credentials.orgId, a.orgId), eq(credentials.id, t.importCredentialId)));
        set.importCredentialId = Object.keys(data).length ? await saveCredential(tx, a.orgId, a.userId, src, body.name ?? t.name, data) : null;
        set.importSource = { ...(set.importSource ?? t.importSource!), test: null };
        set.published = false;
      }
      if (!Object.keys(set).length) return { t, n: 0 };
      const [row] = await tx.update(agentTemplates).set(set).where(and(eq(agentTemplates.orgId, a.orgId), eq(agentTemplates.id, id))).returning();
      const [n] = await tx.execute<{ n: number }>(sql`select count(*)::int n from hires where org_id = ${a.orgId} and template_id = ${id}`);
      return { t: row!, n: Number(n?.n ?? 0) };
    });
    req.audit = { targetType: "agent_template", targetId: id };
    return { import: importOut(out.t, out.n, await database.withOrg(a.orgId, (tx) => credInfo(tx, a.orgId, out.t.importCredentialId))) };
  });

  app.post("/v1/imports/:id/publish", { config: { permission: "catalog.manage", action: "imports.publish" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const t = await database.withOrg(a.orgId, async (tx) => {
      const t = await load(tx, a.orgId, id);
      const src = t.importSource!;
      if (!src.test?.ok) throw conflict("Test the connection successfully before publishing");
      if (src.type === "mcp" && !src.config.toolName) throw badRequest("Choose which MCP tool this agent calls (toolName) before publishing");
      const [row] = await tx.update(agentTemplates).set({ published: true }).where(and(eq(agentTemplates.orgId, a.orgId), eq(agentTemplates.id, id))).returning();
      return row!;
    });
    req.audit = { targetType: "agent_template", targetId: id };
    return { import: importOut(t, 0, await database.withOrg(a.orgId, (tx) => credInfo(tx, a.orgId, t.importCredentialId))) };
  });

  app.post("/v1/imports/:id/unpublish", { config: { permission: "catalog.manage", action: "imports.unpublish" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    const t = await database.withOrg(a.orgId, async (tx) => {
      await load(tx, a.orgId, id);
      const [row] = await tx.update(agentTemplates).set({ published: false }).where(and(eq(agentTemplates.orgId, a.orgId), eq(agentTemplates.id, id))).returning();
      return row!;
    });
    req.audit = { targetType: "agent_template", targetId: id };
    return { import: importOut(t) };
  });

  app.delete("/v1/imports/:id", { config: { permission: "catalog.manage", action: "imports.delete" } }, async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params, "params");
    await database.withOrg(a.orgId, async (tx) => {
      const t = await load(tx, a.orgId, id);
      const [n] = await tx.select({ id: hires.id }).from(hires).where(and(eq(hires.orgId, a.orgId), eq(hires.templateId, id))).limit(1);
      if (n) throw conflict("This agent has been hired; unpublish it instead of deleting");
      await tx.delete(agentTemplates).where(and(eq(agentTemplates.orgId, a.orgId), eq(agentTemplates.id, id)));
      if (t.importCredentialId) await tx.delete(credentials).where(and(eq(credentials.orgId, a.orgId), eq(credentials.id, t.importCredentialId)));
    });
    req.audit = { targetType: "agent_template", targetId: id };
    return { ok: true };
  });
}
