import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { createOrg, createTemplate, internal, loggedIn, makeApp, ownerDb, type TestApp } from "./helpers.js";
import { auditLogs, credentials } from "../src/db/schema.js";
import { credentialAad, EnvKeyProvider, maskSecret, Vault } from "../src/lib/vault.js";
import { randomBytes } from "node:crypto";

let t: TestApp;
beforeAll(async () => { t = await makeApp(); });
afterAll(async () => { await t.app.close(); });

describe("credentials vault", () => {
  it("encrypts, masks, never returns plaintext publicly, decrypts internally with audit", async () => {
    const org = await createOrg();
    const { c } = await loggedIn(t.app, org.id, "admin");
    const secret = "sk-live-THIS-IS-SECRET-1234567890wxyz";
    const r = await c.post("/v1/credentials", { name: "OpenAI", connector: "openai-compatible", type: "api_key", data: { apiKey: secret } });
    expect(r.statusCode).toBe(201);
    expect(r.body).not.toContain(secret);
    expect(r.body).not.toContain("ciphertext");
    expect(r.json().credential.maskedHint).toBe("••••wxyz");
    const list = await c.get("/v1/credentials");
    expect(list.body).not.toContain(secret);
    const id = r.json().credential.id;
    const [row] = await ownerDb.select().from(credentials).where(eq(credentials.id, id));
    expect(row!.ciphertext).not.toContain("SECRET");
    const dec = await internal(t, "GET", `/internal/credentials/${id}?orgId=${org.id}`);
    expect(dec.statusCode).toBe(200);
    expect(dec.json().data.apiKey).toBe(secret);
    const audits = await ownerDb.select().from(auditLogs).where(and(eq(auditLogs.orgId, org.id), eq(auditLogs.action, "credentials.decrypt")));
    expect(audits).toHaveLength(1);
  });

  it("AES-GCM round trip; AAD binds ciphertext to org+credential", async () => {
    const v = new Vault(new EnvKeyProvider(randomBytes(32).toString("base64")));
    const sealed = await v.encrypt("hello", credentialAad("o1", "c1"));
    expect(await v.decrypt(sealed, credentialAad("o1", "c1"))).toBe("hello");
    await expect(v.decrypt(sealed, credentialAad("o2", "c1"))).rejects.toThrow();
    await expect(v.decrypt({ ...sealed, tag: Buffer.alloc(16).toString("base64") }, credentialAad("o1", "c1"))).rejects.toThrow();
    expect(maskSecret({ a: "short" })).toBe("••••");
  });
});

describe("audit log", () => {
  it("writes a row for every successful mutating request, not for failures or GETs", async () => {
    const org = await createOrg();
    const tpl = await createTemplate();
    const { user, c } = await loggedIn(t.app, org.id, "owner");
    const h = await c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 1000, displayName: "Audited" });
    expect(h.statusCode).toBe(201);
    await c.post("/v1/hires", { templateId: "00000000-0000-4000-8000-000000000000", budgetCapKes: 1000 }); // 404
    await c.get("/v1/hires");
    const rows = await ownerDb.select().from(auditLogs).where(eq(auditLogs.orgId, org.id));
    const create = rows.filter((r) => r.action === "hires.create");
    expect(create).toHaveLength(1);
    expect(create[0]!.actorUserId).toBe(user.id);
    expect(create[0]!.targetId).toBe(h.json().hire.id);
    expect(create[0]!.ip).toBeTruthy();
    expect(rows.some((r) => r.action === "auth.login")).toBe(true);
    const api = await c.get("/v1/audit");
    expect(api.statusCode).toBe(200);
    expect(api.json().items.length).toBeGreaterThanOrEqual(2);
  });
});
