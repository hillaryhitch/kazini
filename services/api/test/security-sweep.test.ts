/**
 * Scripted negative-test sweep (docs/SECURITY-REVIEW.md, "Internal sweeps"). It walks the live route table, so a new
 * route is covered automatically: authentication, RBAC matrix, CSRF, internal token, tenant isolation (HTTP and RLS),
 * plus a few abuse probes (rate limit, body limit, cookie flags).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { can, PERMISSIONS, ROLES, type Permission, type Role } from "@kazini/shared";
import { createOrg, createTemplate, loggedIn, makeApp, ownerDb, PASSWORD, createUser, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

const UUID = "00000000-0000-4000-8000-0000000000aa";
const fill = (url: string) => url.replace(/:[A-Za-z]+/g, (m) => (/token|Token/.test(m) ? "x".repeat(24) : UUID));
const v1 = () => t.app.routeTable.filter((r) => r.url.startsWith("/v1/"));
// SSE streams stay open for a valid run; the sweep uses random ids so they 404 fast, but never block the suite on one.
const skip = (r: { url: string }) => r.url.endsWith("/stream");

describe("sweep: route table", () => {
  it("the set of public /v1 routes is exactly the reviewed list", () => {
    const pub = v1().filter((r) => r.public).map((r) => `${r.method} ${r.url}`).sort();
    expect(pub).toEqual([
      "GET /v1/auth/oidc/callback", "GET /v1/auth/oidc/start", "GET /v1/auth/providers", "GET /v1/auth/saml/:id/metadata",
      "GET /v1/auth/sso/:id/callback", "GET /v1/auth/sso/:id/start",
      "POST /v1/auth/accept-invitation", "POST /v1/auth/discover", "POST /v1/auth/ldap/:id/login", "POST /v1/auth/login",
      "POST /v1/auth/saml/:id/acs", "POST /v1/hooks/:pathToken", "POST /v1/hooks/:pathToken/email",
      // Desktop Link: code-gated pairing, and device-token-authenticated upload of a file the server asked for (docs/DESKTOP-LINK.md).
      "POST /v1/devices/pair", "PUT /v1/devices/:id/sync/files", "POST /v1/devices/:id/disconnect",
    ].sort());
  });

  it("only public routes may skip CSRF, and every protected mutation has a permission", () => {
    for (const r of v1()) {
      if (r.public) continue;
      expect(r.permission, `${r.method} ${r.url}`).toBeTruthy();
      expect(r.csrf, `${r.method} ${r.url} must not disable csrf`).not.toBe(false);
    }
  });
});

describe("sweep: authentication", () => {
  it("every protected /v1 route answers 401 without a session", async () => {
    for (const r of v1().filter((x) => !x.public && !skip(x))) {
      const res = await t.app.inject({ method: r.method as "GET", url: fill(r.url), payload: r.method === "GET" ? undefined : {} });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(401);
    }
  });

  it("every /internal route refuses missing and wrong tokens", async () => {
    const internalRoutes = t.app.routeTable.filter((r) => r.url.startsWith("/internal/"));
    expect(internalRoutes.length).toBeGreaterThan(10);
    for (const r of internalRoutes) {
      for (const headers of [{}, { "x-kz-internal-token": "wrong-token-wrong-token-wrong-token-1234" }]) {
        const res = await t.app.inject({ method: r.method as "GET", url: fill(r.url), headers, payload: r.method === "GET" ? undefined : {} });
        expect([401, 403], `${r.method} ${r.url}`).toContain(res.statusCode);
      }
    }
  });

  it("a forged or tampered session cookie is rejected", async () => {
    const org = await createOrg(); const { c } = await loggedIn(t.app, org.id, "owner");
    const good = c.cookies.kz_session!;
    for (const bad of ["x", good + "a", good.slice(0, -2) + "zz", "../../etc/passwd", "' OR 1=1 --"]) {
      const res = await t.app.inject({ method: "GET", url: "/v1/hires", cookies: { kz_session: bad } });
      expect(res.statusCode).toBe(401);
    }
  });
});

describe("sweep: RBAC matrix", () => {
  it("each role gets 403 exactly where it lacks the route's permission", async () => {
    const org = await createOrg();
    const clients = {} as Record<Role, Awaited<ReturnType<typeof loggedIn>>["c"]>;
    for (const role of ROLES) clients[role] = (await loggedIn(t.app, org.id, role)).c;
    const platform = (await loggedIn(t.app, org.id, "viewer", { platformAdmin: true })).c;
    let checked = 0;
    const serverErrors = new Set<string>();
    for (const r of v1().filter((x) => !x.public && !skip(x) && x.url !== "/v1/auth/logout")) { // logout would end the session the sweep reuses
      for (const role of ROLES) {
        // platform-admin routes: a non-admin always gets 403
        const res = await clients[role].req(r.method, fill(r.url), r.method === "GET" ? undefined : {});
        const allowed = r.platformAdmin ? false : !r.permission || r.permission === "authenticated" || can(role, r.permission as Permission);
        if (res.statusCode >= 500) serverErrors.add(`${r.method} ${r.url} -> ${res.statusCode}`);
        if (allowed) expect(res.statusCode, `${role} ${r.method} ${r.url} should pass authorisation`).not.toBe(403);
        else expect(res.statusCode, `${role} ${r.method} ${r.url} should be forbidden`).toBe(403);
        checked++;
      }
    }
    expect([...serverErrors], "unhandled errors (5xx) on empty input").toEqual([]);
    // platform admins pass the platform gate
    const pa = v1().find((r) => r.platformAdmin)!;
    expect((await platform.req(pa.method, pa.url, {})).statusCode).not.toBe(403);
    expect(checked).toBeGreaterThan(400);
    expect(Object.keys(PERMISSIONS).length).toBeGreaterThan(10);
  }, 120_000);

  it("a mutation without the CSRF header is refused on every protected route", async () => {
    const org = await createOrg(); const { c } = await loggedIn(t.app, org.id, "owner");
    for (const r of v1().filter((x) => !x.public && x.method !== "GET")) {
      const res = await c.req(r.method, fill(r.url), {}, { csrf: false });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(403);
      expect(res.json().error?.code ?? res.json().code, `${r.method} ${r.url}`).toBe("csrf_failed");
    }
  }, 60_000);
});

describe("sweep: tenant isolation", () => {
  it("every table with an org_id column has row level security enabled", async () => {
    const rows = await ownerDb.execute<{ table_name: string; rls: boolean }>(sql`
      select c.relname as table_name, c.relrowsecurity as rls
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      join information_schema.columns col on col.table_schema = n.nspname and col.table_name = c.relname and col.column_name = 'org_id'
      where n.nspname = 'public' and c.relkind = 'r'`);
    expect(rows.length).toBeGreaterThan(15);
    const without = rows.filter((r) => !r.rls).map((r) => r.table_name);
    // `sessions` is looked up by token hash before any org is known, so it cannot use the org policy (reviewed in SECURITY-REVIEW.md).
    const allowed = new Set(["sessions"]);
    expect(without.filter((n) => !allowed.has(n))).toEqual([]);
  });

  it("the app role sees zero rows of any org-scoped table without org context, or with another org's", async () => {
    const A = await createOrg(), B = await createOrg();
    const tpl = await createTemplate();
    const { c: a } = await loggedIn(t.app, A.id, "owner");
    await a.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 5000 });
    await a.post("/v1/workflows", { name: "wf" });
    await a.post("/v1/credentials", { name: "k", connector: "slack", type: "bearer", data: { token: "xoxb-1234567890-abcdefghijkl" } });
    const db = t.app.kz.database;
    const tables = (await ownerDb.execute<{ t: string }>(sql`
      select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
      join information_schema.columns col on col.table_schema = n.nspname and col.table_name = c.relname and col.column_name = 'org_id'
      where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity`)).map((r) => r.t);
    let nonEmpty = 0;
    for (const name of tables) {
      const own = await ownerDb.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(name)} where org_id = ${A.id}`);
      if (own[0]!.n > 0) nonEmpty++;
      const asB = await db.withOrg(B.id, (tx) => tx.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(name)} where org_id = ${A.id}`));
      expect(asB[0]!.n, `${name} leaks org A rows to org B`).toBe(0);
      const none = await db.db.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(name)} where org_id = ${A.id}`);
      expect(none[0]!.n, `${name} leaks rows with no org context`).toBe(0);
    }
    expect(nonEmpty).toBeGreaterThan(2);
  }, 60_000);

  it("org B cannot read, change or delete org A's objects through any :id route", async () => {
    const A = await createOrg(), B = await createOrg();
    const tpl = await createTemplate(undefined, 600, { features: ["gateway"], category: "engineering" });
    const { c: a, user: aUser } = await loggedIn(t.app, A.id, "owner");
    const { c: b } = await loggedIn(t.app, B.id, "owner");
    const hired = (await a.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 5000 })).json();
    const hire = hired.hire; const key = hired.gatewayKey;
    const wf = (await a.post("/v1/workflows", { name: "secret-workflow-marker" })).json().workflow;
    const cred = (await a.post("/v1/credentials", { name: "secret-cred-marker", connector: "slack", type: "bearer", data: { token: "xoxb-1234567890-abcdefghijkl" } })).json().credential;
    const priv = (await a.post("/v1/catalog/agents", { name: "Private Marker", title: "Internal", systemPrompt: "A private agent prompt that is long enough.", hourlyRateKes: 300, category: "data" })).json().template;
    const task = await a.post(`/v1/hires/${hire.id}/tasks`, { title: "task-marker" });
    const ids: Record<string, string | undefined> = {
      hires: hire.id, workflows: wf.id, credentials: cred.id, members: aUser.id, templates: priv?.id, runs: task.json().run?.id, tasks: task.json().task?.id,
    };
    expect(ids.hires && ids.workflows && ids.credentials).toBeTruthy();
    const bodyFor = (m: string, url: string): unknown => m === "GET" || m === "DELETE" ? undefined
      : url.endsWith("/tasks") ? { title: "task-marker" } : url.includes("/members/") ? { role: "member" } : url.includes("/workflows/") && m === "PATCH" ? { name: "renamed" }
      : url.includes("/hires/") && m === "PATCH" && !url.includes("gateway") ? { status: "paused" } : url.includes("gateway-keys/") && m === "PATCH" ? { label: "x" } : {};
    const probes: Array<[string, string]> = [
      ["GET", `/v1/hires/${ids.hires}`], ["PATCH", `/v1/hires/${ids.hires}`], ["POST", `/v1/hires/${ids.hires}/release`],
      ["POST", `/v1/hires/${ids.hires}/tasks`], ["GET", `/v1/hires/${ids.hires}/setup`], ["GET", `/v1/hires/${ids.hires}/artifacts`],
      ["GET", `/v1/hires/${ids.hires}/gateway-keys`], ["POST", `/v1/hires/${ids.hires}/gateway-keys`],
      ["PATCH", `/v1/hires/${ids.hires}/gateway-keys/${key.id}`], ["POST", `/v1/hires/${ids.hires}/gateway-keys/${key.id}/rotate`],
      ["POST", `/v1/hires/${ids.hires}/gateway-keys/${key.id}/revoke`],
      ["GET", `/v1/workflows/${ids.workflows}`], ["PATCH", `/v1/workflows/${ids.workflows}`], ["DELETE", `/v1/workflows/${ids.workflows}`],
      ["POST", `/v1/workflows/${ids.workflows}/publish`], ["POST", `/v1/workflows/${ids.workflows}/run`], ["GET", `/v1/workflows/${ids.workflows}/runs`],
      ["DELETE", `/v1/credentials/${ids.credentials}`],
      ["DELETE", `/v1/connections/${ids.credentials}`],
      ["PATCH", `/v1/members/${ids.members}`], ["DELETE", `/v1/members/${ids.members}`],
      ["GET", `/v1/catalog/agents/${ids.templates}`],
      ...(ids.runs ? [["GET", `/v1/runs/${ids.runs}`], ["POST", `/v1/runs/${ids.runs}/cancel`], ["GET", `/v1/runs/${ids.runs}/artifacts`]] as Array<[string, string]> : []),
    ];
    const leaks: string[] = [];
    for (const [m, url] of probes) {
      const res = await b.req(m, url, bodyFor(m, url));
      const body = res.body;
      // Collection sub-routes answer 200 with an empty list for an id that is not yours (same as for a random id).
      const emptyList = res.statusCode === 200 && m === "GET" && /"items":\[\]/.test(body);
      const bad = (![403, 404].includes(res.statusCode) && !emptyList) || /secret-workflow-marker|secret-cred-marker|Private Marker|task-marker|xoxb-/.test(body);
      if (bad) leaks.push(`${m} ${url} -> ${res.statusCode}`);
    }
    expect(leaks).toEqual([]);
    // org A is untouched by the attempts
    expect((await a.get(`/v1/hires/${hire.id}`)).json().hire.status).not.toBe("released");
    expect((await a.get(`/v1/workflows/${wf.id}`)).statusCode).toBe(200);
    // lists never include the other tenant's rows
    for (const list of ["/v1/hires", "/v1/workflows", "/v1/credentials", "/v1/connections", "/v1/imports", "/v1/divisions", "/v1/runs", "/v1/tasks", "/v1/approvals", "/v1/memory", "/v1/trail", "/v1/audit", "/v1/members", "/v1/gateway/keys", "/v1/hire-requests"]) {
      const res = await b.get(list);
      expect(res.body, list).not.toMatch(/secret-workflow-marker|secret-cred-marker|Private Marker|task-marker|xoxb-/);
    }
  }, 60_000);

  it("a session cannot be pointed at an org the user does not belong to", async () => {
    const A = await createOrg(), B = await createOrg();
    const { c } = await loggedIn(t.app, A.id, "owner");
    const res = await c.post("/v1/auth/switch-org", { orgId: B.id });
    expect([403, 404]).toContain(res.statusCode);
    const me = await c.get("/v1/auth/me");
    expect(JSON.stringify(me.json())).not.toContain(B.id);
    // Asking to log in straight into an org the user is not in never selects it: the session lands in the user's own org.
    const u = await createUser(A.id, "owner");
    const d = new (await import("./helpers.js")).Client(t.app);
    await d.login(u.email, PASSWORD, B.id);
    const me2 = await d.get("/v1/auth/me");
    expect(JSON.stringify(me2.json())).not.toContain(B.id);
    expect((await d.get(`/v1/workflows`)).statusCode).toBe(200);
  });
});

describe("sweep: abuse probes", () => {
  it("login is rate limited per client", async () => {
    const small = await makeApp({ LOGIN_RATE_LIMIT_MAX: "5" });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 9; i++) codes.push((await small.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "nobody@test.local", password: "wrong-password-1" } })).statusCode);
      expect(codes.slice(0, 5).every((c) => c === 401)).toBe(true);
      expect(codes.slice(5)).toContain(429);
    } finally { await small.app.close(); }
  });

  it("oversized bodies are rejected and unknown content types do not reach handlers", async () => {
    const org = await createOrg(); const { c } = await loggedIn(t.app, org.id, "owner");
    const big = await c.post("/v1/workflows", { name: "x".repeat(2 * 1024 * 1024) });
    expect(big.statusCode).toBe(413);
    const odd = await t.app.inject({ method: "POST", url: "/v1/auth/login", headers: { "content-type": "text/plain" }, payload: "email=a" });
    expect([400, 415]).toContain(odd.statusCode);
  });

  it("session cookies are HttpOnly, SameSite and the login response sets no wildcard CORS", async () => {
    const org = await createOrg(); const u = await createUser(org.id, "owner");
    const res = await t.app.inject({ method: "POST", url: "/v1/auth/login", headers: { origin: "https://evil.example" }, payload: { email: u.email, password: PASSWORD, orgId: org.id } });
    const set = ([] as string[]).concat(res.headers["set-cookie"] as string | string[]).join("\n");
    expect(set).toMatch(/kz_session=[^;]+;.*HttpOnly/i);
    expect(set).toMatch(/SameSite=(Lax|Strict)/i);
    expect(res.headers["access-control-allow-origin"]).not.toBe("*");
    expect(res.headers["access-control-allow-origin"]).not.toBe("https://evil.example");
  });

  it("security headers are present on API responses", async () => {
    const res = await t.app.inject({ method: "GET", url: "/healthz" });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(res.headers["content-security-policy"])).toContain("frame-ancestors 'none'");
  });
});
