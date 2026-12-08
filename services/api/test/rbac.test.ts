import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOrg, createTemplate, internal, loggedIn, makeApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

describe("RBAC", () => {
  it("viewer can read but cannot hire", async () => {
    const org = await createOrg();
    const tpl = await createTemplate();
    const { c } = await loggedIn(t.app, org.id, "viewer");
    expect((await c.get("/v1/hires")).statusCode).toBe(200);
    const r = await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 });
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe("forbidden");
  });

  it("member cannot manage credentials, view billing or audit", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id, "member");
    expect((await c.post("/v1/credentials", { name: "x", connector: "slack", type: "bearer", data: { token: "abc" } })).statusCode).toBe(403);
    expect((await c.get("/v1/billing/summary")).statusCode).toBe(403);
    expect((await c.get("/v1/audit")).statusCode).toBe(403);
  });

  it("hiring is admin-only: managers and members get 403, admins can hire", async () => {
    const org = await createOrg();
    const tpl = await createTemplate();
    for (const role of ["manager", "member"] as const) {
      const { c } = await loggedIn(t.app, org.id, role);
      expect((await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000 })).statusCode).toBe(403);
      expect((await c.post("/v1/divisions", { structure: { roles: [{ key: "lead", title: "Lead", templateId: tpl.id, reportsTo: null }] }, name: "D", goal: "G", budgetCapKes: 1000 })).statusCode).toBe(403);
    }
    const { c: admin } = await loggedIn(t.app, org.id, "admin");
    expect((await admin.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000, autoApprove: true })).statusCode).toBe(201);
  });

  it("only platform admins create orgs", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id, "owner");
    expect((await c.post("/v1/orgs", { name: "New Co", slug: "new-co-x", ownerEmail: "o@x.test" })).statusCode).toBe(403);
    const { c: pa } = await loggedIn(t.app, org.id, "owner", { platformAdmin: true });
    const r = await pa.post("/v1/orgs", { name: "New Co", slug: `new-co-${Date.now()}`, ownerEmail: "o@x.test" });
    expect(r.statusCode).toBe(201);
    expect(r.json().ownerInvitationToken).toBeTruthy();
  });

  it("unauthenticated requests are rejected", async () => {
    expect((await t.app.inject({ method: "GET", url: "/v1/hires" })).statusCode).toBe(401);
  });

  it("internal routes reject missing or wrong tokens", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    expect((await t.app.inject({ method: "GET", url: `/internal/runs/${id}/context` })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "GET", url: `/internal/runs/${id}/context`, headers: { "x-kz-internal-token": "x".repeat(64) } })).statusCode).toBe(401);
    expect((await internal(t, "GET", `/internal/runs/${id}/context`)).statusCode).toBe(404);
  });
});
