import { ConnectorManifest } from "@kazini/shared";
import { describe, expect, it } from "vitest";
import { capture, ORG, setup, TOKEN } from "./helpers.js";

describe("auth & catalog", () => {
  it("requires the internal token on everything but /healthz", async () => {
    const { app } = await setup();
    expect((await app.inject({ url: "/healthz" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/connectors" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/connectors", headers: { "x-kz-internal-token": "wrong" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/execute", payload: {} })).statusCode).toBe(401);
    expect((await app.inject({ url: "/connectors", headers: { "x-kz-internal-token": TOKEN } })).statusCode).toBe(200);
  });

  it("catalog entries are valid manifests with risks, icons and auth", async () => {
    const { call } = await setup();
    const catalog = (await call("GET", "/connectors")).json() as Array<Record<string, any>>;
    expect(catalog.length).toBeGreaterThanOrEqual(33);
    const keys = catalog.map((c) => c.key);
    for (const k of ["http", "webhook-response", "slack", "microsoft-teams", "outlook-mail", "gmail", "google-sheets", "google-drive", "notion", "jira", "github", "salesforce", "hubspot", "airtable", "postgres", "mysql", "openai-compatible", "whatsapp-cloud-api", "twilio-sms", "africas-talking-sms", "mpesa-daraja", "stripe", "sendgrid", "smtp", "s3", "rss", "web-scrape", "web-search", "pdf-extract", "csv-parse", "json-transform", "date-time", "crypto-hash"]) {
      expect(keys).toContain(k);
    }
    for (const c of catalog) {
      expect(ConnectorManifest.safeParse(c).success).toBe(true);
      expect(["simple-icons", "emoji"]).toContain(c.iconType);
      for (const a of c.actions) {
        expect(["low", "high"]).toContain(a.risk);
        expect(a.inputSchema.type).toBe("object");
      }
    }
    const risk = (c: string, a: string) => catalog.find((x) => x.key === c)!.actions.find((x: any) => x.key === a)!.risk;
    expect(risk("slack", "post_message")).toBe("high");
    expect(risk("slack", "list_channels")).toBe("low");
    expect(risk("mpesa-daraja", "stk_push")).toBe("high");
    expect(risk("postgres", "query")).toBe("low");
    expect(risk("s3", "delete_object")).toBe("high");
    const one = await call("GET", "/connectors/slack");
    expect(one.json().key).toBe("slack");
    expect((await call("GET", "/connectors/nope")).statusCode).toBe(404);
  });
});

describe("POST /execute", () => {
  it("rejects malformed envelopes with 400", async () => {
    const { call } = await setup();
    const r = await call("POST", "/execute", { connector: "http", action: "get", orgId: "not-a-uuid" });
    expect(r.statusCode).toBe(400);
    expect(r.json().ok).toBe(false);
  });

  it("maps unknown connector/action, invalid input, credential problems to ok:false", async () => {
    const { exec } = await setup();
    expect(await exec({ connector: "nope", action: "x" })).toMatchObject({ ok: false, code: "not_found" });
    expect(await exec({ connector: "slack", action: "nope", credential: { type: "bearer", data: { token: "xoxb-1234567" } } })).toMatchObject({ ok: false, code: "not_found" });
    expect(await exec({ connector: "slack", action: "post_message", input: { channel: "C1", text: "hi" } })).toMatchObject({ ok: false, code: "credential_missing" });
    expect(await exec({ connector: "slack", action: "post_message", input: { channel: "C1", text: "hi" }, credential: { type: "api_key", data: { apiKey: "k" } } })).toMatchObject({ ok: false, code: "credential_mismatch" });
    const bad = await exec({ connector: "slack", action: "post_message", input: { channel: "C1", extra: 1 }, credential: { type: "bearer", data: { token: "xoxb-1234567" } } });
    expect(bad).toMatchObject({ ok: false, code: "invalid_input" });
    expect(bad.error).toMatch(/text/);
  });

  it("oauth2 connectors also accept bearer credentials; missing required credential fields are reported", async () => {
    const { exec, mock } = await setup();
    capture(mock.get("https://gmail.googleapis.com"), { path: (p) => p.startsWith("/gmail/v1/users/me/messages?") }, 200, { messages: [] });
    expect((await exec({ connector: "gmail", action: "list_messages", input: {}, credential: { type: "bearer", data: { token: "ya29.zzzzzz" } } })).ok).toBe(true);
    expect(await exec({ connector: "jira", action: "get_issue", input: { issueKey: "A-1" }, credential: { type: "basic", data: { username: "a@b.co" } } })).toMatchObject({ ok: false, code: "credential_missing" });
  });

  it("never echoes credential values in errors or outputs", async () => {
    const { exec, mock } = await setup();
    const secret = "sk_live_SUPERSECRETVALUE123";
    mock.get("https://api.example").intercept({ path: "/echo" }).reply(400, { error: { message: `bad key ${secret}` } }, { headers: { "content-type": "application/json" } });
    const r = await exec({ connector: "http", action: "get", input: { url: "https://api.example/echo" }, credential: { type: "bearer", data: { token: secret, allowedHosts: "api.example" } } });
    expect(JSON.stringify(r)).not.toContain(secret);
    expect(JSON.stringify(r)).toContain("[REDACTED]");
  });

  it("executes declarative manifests (path params, query, json body, auth placement)", async () => {
    const { exec, mock } = await setup();
    const manifest = {
      key: "acme-crm", name: "Acme CRM", category: "custom", description: "Acme",
      auth: { type: "api_key", fields: [{ key: "apiKey", label: "API key", secret: true }] },
      actions: [
        { key: "get_customer", name: "Get", description: "Get", risk: "low", inputSchema: { type: "object", properties: { id: { type: "string" }, expand: { type: "string" } }, required: ["id"] } },
        { key: "create_note", name: "Note", description: "Note", risk: "high", inputSchema: { type: "object", properties: { id: { type: "string" }, body: { type: "object" } }, required: ["id", "body"] } },
      ],
      http: {
        baseUrl: "https://api.acme.example/v2",
        actions: { get_customer: { method: "GET", path: "/customers/{id}", query: ["expand"] }, create_note: { method: "POST", path: "/customers/{id}/notes", body: "json" } },
        authPlacement: { in: "header", name: "X-Acme-Key" },
      },
    };
    const pool = mock.get("https://api.acme.example");
    const g = capture(pool, { path: "/v2/customers/c%2F1?expand=orders" }, 200, { id: "c/1" });
    const r1 = await exec({ connector: "acme-crm", action: "get_customer", manifest, input: { id: "c/1", expand: "orders" }, credential: { type: "api_key", data: { apiKey: "acme-key-123" } } });
    expect(r1).toMatchObject({ ok: true, output: { status: 200, data: { id: "c/1" } }, risk: "low" });
    expect(g[0]!.headers["x-acme-key"]).toBe("acme-key-123");
    const p = capture(pool, { path: "/v2/customers/9/notes", method: "POST" }, 201, { id: "n1" });
    const r2 = await exec({ connector: "acme-crm", action: "create_note", manifest, input: { id: "9", body: { text: "hello" } }, credential: { type: "api_key", data: { apiKey: "acme-key-123" } } });
    expect(r2).toMatchObject({ ok: true, risk: "high" });
    expect(p[0]!.json()).toEqual({ text: "hello" });
    expect(await exec({ connector: "acme-crm", action: "get_customer", manifest, input: { id: ".." }, credential: { type: "api_key", data: { apiKey: "acme-key-123" } } })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await exec({ connector: "acme-crm", action: "get_customer", manifest, input: { id: "1" }, credential: { type: "bearer", data: { token: "x" } } })).toMatchObject({ ok: false, code: "credential_mismatch" });
    expect(await exec({ connector: "slack", action: "x", manifest: { ...manifest, key: "slack" } })).toMatchObject({ ok: false, code: "invalid_request" });
    expect(await exec({ connector: "acme-crm", action: "get_customer", manifest: { ...manifest, http: { ...manifest.http, baseUrl: "http://internal.corp" } }, input: { id: "1" }, credential: { type: "api_key", data: { apiKey: "acme-key-123" } } })).toMatchObject({ ok: false, code: "blocked" });
  });
});
