import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import * as schema from "../src/db/schema.js";
import { MemoryEnqueuer } from "../src/lib/queue.js";
import type { ConnectorsClient } from "../src/lib/connectors.js";
import { hashPassword } from "../src/lib/auth.js";
import { INTERNAL_TOKEN_HEADER, suggestHourlyRateKes, type Role } from "@kazini/shared";
import { unavailable } from "../src/lib/errors.js";
import type { SsoRouteOptions } from "../src/routes/sso.js";

export const PASSWORD = "Correct-Horse-Battery-9";
export const owner = postgres(process.env.DATABASE_URL!, { max: 2, onnotice: () => {} });
export const ownerDb = drizzle(owner, { schema });

export class FakeConnectors implements ConnectorsClient {
  down = false;
  async list() { if (this.down) throw unavailable("Connectors service is unavailable", "connectors_unavailable"); return [{ key: "slack", name: "Slack", category: "chat", description: "Slack", auth: { type: "bearer", fields: [] }, actions: [] }]; }
  async get(key: string) { if (this.down) throw unavailable("x", "connectors_unavailable"); return key === "slack" ? { key: "slack", name: "Slack" } : null; }
  /** Last execute() call and the canned reply (tests set `reply`). */
  lastExecute: Parameters<ConnectorsClient["execute"]>[0] | null = null;
  reply: { ok: boolean; output?: unknown; error?: string; code?: string } = { ok: true, output: { protocol: "webhook", name: "Fake agent", description: "A fake", skills: ["a", "b"], details: {} } };
  async execute(input: Parameters<ConnectorsClient["execute"]>[0]) { if (this.down) throw unavailable("Connectors service is unavailable", "connectors_unavailable"); this.lastExecute = input; return this.reply; }
  async generate(input: { name: string }) {
    return { key: input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name: input.name, category: "custom", description: "gen", auth: { type: "none" as const, fields: [] },
      actions: [{ key: "list", name: "List", description: "List", risk: "low" as const, inputSchema: {} }] };
  }
}

export interface TestApp { app: FastifyInstance; enqueuer: MemoryEnqueuer; connectors: FakeConnectors; token: string }
export async function makeApp(env: Record<string, string> = {}, opts: { sso?: SsoRouteOptions } = {}): Promise<TestApp> {
  const config = loadConfig({ ...process.env, ...env });
  const enqueuer = new MemoryEnqueuer();
  const connectors = new FakeConnectors();
  const app = await buildApp({ config: process.env.KZ_TEST_DEBUG ? { ...config, LOG_LEVEL: "error" } : config, logger: process.env.KZ_TEST_DEBUG ? undefined : false, scheduler: false, services: { enqueuer, connectors }, sso: opts.sso });
  await app.ready();
  return { app, enqueuer, connectors, token: config.KZ_INTERNAL_TOKEN };
}

let n = 0;
export const uniq = (p: string) => `${p}-${Date.now().toString(36)}-${(n++).toString(36)}`;

export async function createOrg(opts: { name?: string; kind?: "internal" | "external"; markupPct?: number; slug?: string } = {}) {
  const [o] = await ownerDb.insert(schema.orgs).values({ name: opts.name ?? "Org", slug: opts.slug ?? uniq("org"), kind: opts.kind ?? "external", markupPct: opts.markupPct ?? 0 }).returning();
  return o!;
}
let hashCache: Promise<string> | null = null;
export async function createUser(orgId: string | null, role: Role = "owner", opts: { platformAdmin?: boolean } = {}) {
  hashCache ??= hashPassword(PASSWORD);
  const [u] = await ownerDb.insert(schema.users).values({ email: `${uniq("u")}@test.local`, name: "Test User", passwordHash: await hashCache, platformAdmin: opts.platformAdmin ?? false }).returning();
  if (orgId) await ownerDb.insert(schema.memberships).values({ orgId, userId: u!.id, role });
  return u!;
}
export async function addMember(orgId: string, userId: string, role: Role) {
  await ownerDb.insert(schema.memberships).values({ orgId, userId, role });
}

export async function createTemplate(slug = uniq("tpl"), rate = 400, extra: { features?: string[]; category?: string } = {}) {
  const [t] = await ownerDb.insert(schema.agentTemplates).values({
    slug, name: "Tester", title: "Test Analyst", summary: "s", skills: ["testing"], systemPrompt: "You are a test agent with a long enough prompt.",
    defaultTools: [], hourlyRateKes: rate || suggestHourlyRateKes({ inputUsdPerMTok: 2, outputUsdPerMTok: 10, usdKes: 129 }), model: "m", category: extra.category ?? "research", features: extra.features ?? [], evalScore: 80,
  }).returning();
  return t!;
}

export function cookiesOf(res: LightMyRequestResponse): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of res.cookies) out[c.name] = c.value;
  return out;
}

export class Client {
  cookies: Record<string, string> = {};
  csrf = "";
  constructor(private readonly app: FastifyInstance) {}
  async login(email: string, password = PASSWORD, orgId?: string) {
    const res = await this.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email, password, orgId }, cookies: this.cookies });
    if (res.statusCode !== 200) throw new Error(`login failed ${res.statusCode} ${res.body}`);
    Object.assign(this.cookies, cookiesOf(res));
    this.csrf = res.json().csrfToken;
    return res.json();
  }
  req(method: string, url: string, payload?: unknown, opts: { csrf?: boolean; headers?: Record<string, string> } = {}) {
    return this.app.inject({
      method: method as "GET", url, payload: payload as object, cookies: this.cookies,
      headers: { ...(opts.csrf === false || method === "GET" ? {} : { "x-kz-csrf": this.csrf }), ...(opts.headers ?? {}) },
    });
  }
  get(url: string) { return this.req("GET", url); }
  post(url: string, body?: unknown) { return this.req("POST", url, body ?? {}); }
  patch(url: string, body?: unknown) { return this.req("PATCH", url, body ?? {}); }
  del(url: string) { return this.req("DELETE", url); }
}

export async function loggedIn(app: FastifyInstance, orgId: string, role: Role = "owner", opts: { platformAdmin?: boolean } = {}) {
  const user = await createUser(orgId, role, opts);
  const c = new Client(app);
  await c.login(user.email, PASSWORD, orgId);
  return { user, c };
}

export function internal(t: TestApp, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) {
  return t.app.inject({ method: method as "GET", url, payload: payload as object, headers: { [INTERNAL_TOKEN_HEADER]: t.token, ...headers } });
}
