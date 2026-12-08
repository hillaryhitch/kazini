import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, cookiesOf, createOrg, createUser, loggedIn, makeApp, PASSWORD, ownerDb, type TestApp } from "./helpers.js";
import { sessions } from "../src/db/schema.js";
import { eq } from "drizzle-orm";
import { createHash } from "node:crypto";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

describe("auth", () => {
  it("logs in, sets secure cookies, stores only a hash, and returns /me", async () => {
    const org = await createOrg();
    const u = await createUser(org.id, "admin");
    const res = await t.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: u.email.toUpperCase(), password: PASSWORD } });
    expect(res.statusCode).toBe(200);
    const session = res.cookies.find((c) => c.name === "kz_session")!;
    expect(session.httpOnly).toBe(true);
    expect(session.sameSite).toBe("Lax");
    const csrf = res.cookies.find((c) => c.name === "kz_csrf")!;
    expect(csrf.httpOnly).toBeFalsy();
    const body = res.json();
    expect(body.csrfToken).toBe(csrf.value);
    expect(body.role).toBe("admin");
    expect(body.currentOrg.id).toBe(org.id);
    expect(body.permissions).toContain("members.manage");
    const rows = await ownerDb.select().from(sessions).where(eq(sessions.userId, u.id));
    expect(rows[0]!.tokenHash).toBe(createHash("sha256").update(session.value).digest("hex"));
    expect(rows[0]!.tokenHash).not.toBe(session.value);

    const me = await t.app.inject({ method: "GET", url: "/v1/auth/me", cookies: cookiesOf(res) });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.email).toBe(u.email);
    expect(me.json().memberships).toHaveLength(1);
  });

  it("rejects bad credentials with a generic error", async () => {
    const org = await createOrg();
    const u = await createUser(org.id);
    const bad = await t.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: u.email, password: "nope-nope-nope" } });
    expect(bad.statusCode).toBe(401);
    const unknown = await t.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "ghost@test.local", password: "nope-nope-nope" } });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().error.code).toBe(bad.json().error.code);
  });

  it("requires CSRF double-submit on mutating requests", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id, "owner");
    const tplRes = await c.get("/v1/catalog/agents");
    expect(tplRes.statusCode).toBe(200);
    const noHeader = await c.req("POST", "/v1/auth/switch-org", { orgId: org.id }, { csrf: false });
    expect(noHeader.statusCode).toBe(403);
    expect(noHeader.json().error.code).toBe("csrf_failed");
    const wrong = await c.req("POST", "/v1/auth/switch-org", { orgId: org.id }, { csrf: false, headers: { "x-kz-csrf": "forged" } });
    expect(wrong.statusCode).toBe(403);
    // Header equal to a forged cookie still fails: token is bound to the session hash.
    const forged = await t.app.inject({ method: "POST", url: "/v1/auth/switch-org", payload: { orgId: org.id }, cookies: { ...c.cookies, kz_csrf: "attacker" }, headers: { "x-kz-csrf": "attacker" } });
    expect(forged.statusCode).toBe(403);
    const ok = await c.post("/v1/auth/switch-org", { orgId: org.id });
    expect(ok.statusCode).toBe(200);
  });

  it("logout destroys the session", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id);
    const out = await c.post("/v1/auth/logout");
    expect(out.statusCode).toBe(200);
    const me = await c.get("/v1/auth/me");
    expect(me.statusCode).toBe(401);
  });

  it("rotates the session on login (old token invalid)", async () => {
    const org = await createOrg();
    const u = await createUser(org.id);
    const c = new Client(t.app);
    await c.login(u.email);
    const old = { ...c.cookies };
    await c.login(u.email);
    const me = await t.app.inject({ method: "GET", url: "/v1/auth/me", cookies: old });
    expect(me.statusCode).toBe(401);
  });

  it("expires idle sessions", async () => {
    const org = await createOrg();
    const { user, c } = await loggedIn(t.app, org.id);
    await ownerDb.update(sessions).set({ lastSeenAt: new Date(Date.now() - 13 * 3600_000) }).where(eq(sessions.userId, user.id));
    expect((await c.get("/v1/auth/me")).statusCode).toBe(401);
  });

  it("rate limits login per IP+email (5/min)", async () => {
    const strict = await makeApp({ LOGIN_RATE_LIMIT_MAX: "5" });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 7; i++) {
        const r = await strict.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "victim@test.local", password: "wrong-password" } });
        codes.push(r.statusCode);
      }
      expect(codes.slice(0, 5).every((c) => c === 401)).toBe(true);
      expect(codes[5]).toBe(429);
    } finally { await strict.app.close(); }
  });

  it("OIDC routes return 404 when not configured", async () => {
    const r = await t.app.inject({ method: "GET", url: "/v1/auth/oidc/start" });
    expect(r.statusCode).toBe(404);
  });

  it("accepts an invitation and creates a member", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id, "admin");
    const inv = await c.post("/v1/invitations", { email: "newbie@test.local", role: "member" });
    expect(inv.statusCode).toBe(201);
    const ownerInvite = await c.post("/v1/invitations", { email: "boss@test.local", role: "owner" });
    expect(ownerInvite.statusCode).toBe(403); // cannot invite above own role
    const acc = await t.app.inject({ method: "POST", url: "/v1/auth/accept-invitation", payload: { token: inv.json().token, name: "Newbie", password: "a-very-long-password" } });
    expect(acc.statusCode).toBe(200);
    expect(acc.json().role).toBe("member");
    const again = await t.app.inject({ method: "POST", url: "/v1/auth/accept-invitation", payload: { token: inv.json().token, password: "a-very-long-password" } });
    expect(again.statusCode).toBe(400);
  });
});
