/** Agent import: draft -> test -> configure -> publish, vault binding, manifest, run context for the runtime. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createOrg, internal, loggedIn, makeApp, ownerDb, type TestApp } from "./helpers.js";
import { auditLogs, credentials } from "../src/db/schema.js";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

const hook = { type: "webhook", url: "https://agent.example.com/hook?key=urlsecret" };

describe("agent import", () => {
  it("admins only: create a draft with a vault credential bound to the source host", async () => {
    const org = await createOrg();
    const admin = await loggedIn(t.app, org.id, "admin");
    const member = await loggedIn(t.app, org.id, "member");
    expect((await member.c.post("/v1/imports", { source: hook })).statusCode).toBe(403);
    expect((await member.c.get("/v1/imports")).statusCode).toBe(403);

    const res = await admin.c.post("/v1/imports", { source: hook, credential: { token: "tok-super-secret-1" }, name: "Invoice Bot" });
    expect(res.statusCode).toBe(201);
    const imp = res.json().import;
    expect(imp).toMatchObject({ name: "Invoice Bot", kind: "imported", published: false, evalScore: null, risk: "high", source: { type: "webhook", test: null } });
    expect(JSON.stringify(res.json())).not.toContain("tok-super-secret-1");
    const [cred] = await ownerDb.select().from(credentials).where(eq(credentials.id, imp.credential.id));
    expect(cred).toMatchObject({ connector: "agent-webhook", scope: "org" });

    // The runtime-facing release is bound to the source host.
    const ctxCred = await internal(t, "GET", `/internal/credentials/${imp.credential.id}?orgId=${org.id}&connector=agent-webhook`);
    expect(ctxCred.json().data).toMatchObject({ token: "tok-super-secret-1", allowedHosts: "agent.example.com" });
    expect((await internal(t, "GET", `/internal/credentials/${imp.credential.id}?orgId=${org.id}&connector=slack`)).statusCode).toBeGreaterThanOrEqual(400);
    const acts = (await ownerDb.select().from(auditLogs).where(eq(auditLogs.orgId, org.id))).map((a) => a.action);
    expect(acts).toContain("imports.create");
    expect(JSON.stringify(await ownerDb.select().from(auditLogs).where(eq(auditLogs.orgId, org.id)))).not.toContain("tok-super-secret-1");
  });

  it("test -> publish: needs a passing test, then shows in the catalogue with evaluation pending and no URL leaked", async () => {
    const org = await createOrg();
    const admin = await loggedIn(t.app, org.id, "admin");
    const member = await loggedIn(t.app, org.id, "member");
    const imp = (await admin.c.post("/v1/imports", { source: hook, credential: { token: "tok-super-secret-2" } })).json().import;
    expect((await admin.c.post(`/v1/imports/${imp.id}/publish`, {})).statusCode).toBe(409);

    t.connectors.reply = { ok: false, error: "Webhook agent error: 502" };
    const bad = (await admin.c.post(`/v1/imports/${imp.id}/test`, {})).json().test;
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining("502") });
    expect((await admin.c.post(`/v1/imports/${imp.id}/publish`, {})).statusCode).toBe(409);

    t.connectors.reply = { ok: true, output: { protocol: "webhook", name: "agent.example.com", description: "HTTP webhook", skills: ["invoices"], details: { status: 200 } } };
    const ok = (await admin.c.post(`/v1/imports/${imp.id}/test`, {})).json().test;
    expect(ok).toMatchObject({ ok: true, described: { skills: ["invoices"] } });
    expect(t.connectors.lastExecute).toMatchObject({ orgId: org.id, connector: "agent-webhook", action: "describe", input: { url: hook.url }, credential: { type: "custom", data: { token: "tok-super-secret-2", allowedHosts: "agent.example.com" } } });

    const cfg = await admin.c.patch(`/v1/imports/${imp.id}`, { name: "Invoice Bot", title: "Accounts payable", summary: "Matches invoices.", skills: ["invoices", "matching"], hourlyRateKes: 450, risk: "low", dataAccess: [] });
    expect(cfg.json().import).toMatchObject({ title: "Accounts payable", hourlyRateKes: 450, risk: "low", skills: ["invoices", "matching"], published: false });
    const pub = await admin.c.post(`/v1/imports/${imp.id}/publish`, {});
    expect(pub.statusCode).toBe(200);
    expect(pub.json().import.published).toBe(true);

    const cat = (await member.c.get("/v1/catalog/agents")).json().items.find((x: { id: string }) => x.id === imp.id);
    expect(cat).toMatchObject({ kind: "imported", evalScore: null, imported: { type: "webhook", host: "agent.example.com", tested: true } });
    expect(JSON.stringify(cat)).not.toContain("urlsecret");

    // Editing the source or credential takes it off the shelf until it is tested again.
    const edit = (await admin.c.patch(`/v1/imports/${imp.id}`, { source: { type: "webhook", url: "https://agent.example.com/v2" } })).json().import;
    expect(edit).toMatchObject({ published: false, source: { test: null } });
    expect((await admin.c.patch(`/v1/imports/${imp.id}`, { source: { type: "a2a", cardUrl: "https://agent.example.com/c" } })).statusCode).toBe(400);
  });

  it("manifest: YAML and JSON create drafts; junk and unknown credential fields are rejected", async () => {
    const org = await createOrg();
    const admin = await loggedIn(t.app, org.id, "admin");
    const yaml = [
      "name: Finance Agent", "title: Bookkeeper", "summary: Posts entries", "skills: [ledger, tax]", "hourlyRateKes: 300", "risk: low", "category: finance",
      "source:", "  type: openai", "  baseUrl: https://llm.example.com/v1", "  model: ledger-1",
    ].join("\n");
    const y = await admin.c.post("/v1/imports/manifest", { manifest: yaml, credential: { token: "sk-live-abcdef" } });
    expect(y.statusCode).toBe(201);
    expect(y.json().import).toMatchObject({ name: "Finance Agent", title: "Bookkeeper", hourlyRateKes: 300, risk: "low", category: "finance", source: { type: "openai", config: { model: "ledger-1" } } });
    const j = await admin.c.post("/v1/imports/manifest", { manifest: JSON.stringify({ name: "Copilot HR", source: { type: "copilot-studio" }, credential: { tokenEndpoint: "https://env.api.powerplatform.com/x" } }) });
    expect(j.statusCode).toBe(201);
    expect((await admin.c.post("/v1/imports/manifest", { manifest: "name: [unclosed" })).statusCode).toBe(400);
    expect((await admin.c.post("/v1/imports/manifest", { manifest: JSON.stringify({ source: { type: "webhook", url: "https://u:p@x.example.com/h" } }) })).statusCode).toBe(400);
    expect((await admin.c.post("/v1/imports/manifest", { manifest: JSON.stringify({ source: { type: "webhook", url: "https://x.example.com/h" }, credential: { evil: "1" } }) })).statusCode).toBe(400);
    expect((await admin.c.post("/v1/imports", { source: { type: "agentcore", agentRuntimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/abc" } })).statusCode).toBe(400);
    expect((await admin.c.post("/v1/imports", { source: { type: "webhook", url: "ftp://x.example.com" } })).statusCode).toBe(400);
  });

  it("hired imported agents give the runtime what it needs, and an MCP agent needs a tool before it can be published", async () => {
    const org = await createOrg();
    const admin = await loggedIn(t.app, org.id, "admin");
    const imp = (await admin.c.post("/v1/imports", { source: { type: "mcp", url: "https://mcp.example.com/mcp" }, credential: { token: "mcp-token-123" } })).json().import;
    t.connectors.reply = { ok: true, output: { protocol: "mcp", name: "Docs", description: "", skills: ["ask"], details: {} } };
    await admin.c.post(`/v1/imports/${imp.id}/test`, {});
    expect((await admin.c.post(`/v1/imports/${imp.id}/publish`, {})).statusCode).toBe(400);
    await admin.c.patch(`/v1/imports/${imp.id}`, { source: { type: "mcp", url: "https://mcp.example.com/mcp", toolName: "ask" } });
    await admin.c.post(`/v1/imports/${imp.id}/test`, {});
    expect((await admin.c.post(`/v1/imports/${imp.id}/publish`, {})).statusCode).toBe(200);

    const hire = (await admin.c.post("/v1/hires", { templateId: imp.id, budgetCapKes: 500 })).json().hire;
    const runId = (await admin.c.post(`/v1/hires/${hire.id}/tasks`, { title: "Look it up" })).json().runId as string;
    const ctx = (await internal(t, "GET", `/internal/runs/${runId}/context?orgId=${org.id}`)).json();
    expect(ctx.hire.imported).toMatchObject({ type: "mcp", connector: "agent-mcp", config: { url: "https://mcp.example.com/mcp", toolName: "ask" }, risk: "high", dataAccess: [] });
    expect(typeof ctx.hire.imported.credentialId).toBe("string");

    expect((await admin.c.del(`/v1/imports/${imp.id}`)).statusCode).toBe(409);
    const draft = (await admin.c.post("/v1/imports", { source: hook })).json().import;
    expect((await admin.c.del(`/v1/imports/${draft.id}`)).statusCode).toBe(200);
  });
  it("Agentspace agents import with a service-account credential, test through the Agentspace connector, and reach the runtime with their engine", async () => {
    const org = await createOrg();
    const admin = await loggedIn(t.app, org.id, "admin");
    const engine = "projects/my-proj-123/locations/global/collections/default_collection/engines/sales-app_1700000000";
    expect((await admin.c.post("/v1/imports", { source: { type: "agentspace", engine: "projects/p/locations/global/collections/c/engines/../x" } })).statusCode).toBe(400);
    expect((await admin.c.post("/v1/imports", { source: { type: "agentspace", engine } })).statusCode).toBe(400); // needs a key or token
    const created = await admin.c.post("/v1/imports", { source: { type: "agentspace", engine, agentId: "forecaster" }, credential: { accessToken: "ya29.agentspace-secret" } });
    expect(created.statusCode).toBe(201);
    const imp = created.json().import;
    expect(imp.source).toMatchObject({ type: "agentspace", host: "agentspace" });
    t.connectors.reply = { ok: true, output: { protocol: "agentspace", name: "Sales app", description: "Gemini Enterprise", skills: [], details: { agent: "forecaster" } } };
    const tested = (await admin.c.post(`/v1/imports/${imp.id}/test`, {})).json().test;
    expect(tested).toMatchObject({ ok: true });
    expect(t.connectors.lastExecute).toMatchObject({ connector: "agent-agentspace", action: "describe", input: { engine, agentId: "forecaster" }, credential: { type: "custom", data: { accessToken: "ya29.agentspace-secret" } } });
    expect(JSON.stringify(created.json())).not.toContain("ya29.agentspace-secret");
  });
});
