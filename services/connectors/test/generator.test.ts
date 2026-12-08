import { ConnectorManifest } from "@kazini/shared";
import { describe, expect, it } from "vitest";
import { convertOpenApi, MAX_ACTIONS, parseSpecText } from "../src/generator/openapi.js";
import { capture, setup } from "./helpers.js";

const yamlSpec = `
openapi: 3.0.3
info: { title: Duka API, description: Shop inventory and orders }
servers:
  - url: https://{region}.duka.example/v1
    variables: { region: { default: eu } }
security: [ { ApiKeyAuth: [] } ]
components:
  securitySchemes:
    ApiKeyAuth: { type: apiKey, in: header, name: X-Duka-Key }
  parameters:
    ProductId: { name: productId, in: path, required: true, schema: { type: string } }
  schemas:
    Product:
      type: object
      required: [name]
      properties:
        id: { type: string, readOnly: true }
        name: { type: string, example: Soap }
        price: { type: number, format: double, nullable: true }
        parent: { $ref: '#/components/schemas/Product' }
paths:
  /products:
    get:
      operationId: listProducts
      summary: List products
      parameters:
        - { name: limit, in: query, schema: { type: integer, format: int32 } }
        - { name: X-Trace, in: header, schema: { type: string } }
    post:
      operationId: createProduct
      summary: Create a product
      requestBody:
        required: true
        content: { application/json: { schema: { $ref: '#/components/schemas/Product' } } }
  /products/{productId}:
    parameters: [ { $ref: '#/components/parameters/ProductId' } ]
    get: { summary: Get product }
    delete: { operationId: deleteProduct }
  /upload:
    post:
      operationId: upload
      requestBody: { content: { multipart/form-data: { schema: { type: object } } } }
`;

describe("OpenAPI conversion", () => {
  it("maps operations, params, body, auth and risk deterministically", () => {
    const { manifest, warnings } = convertOpenApi(parseSpecText(yamlSpec), { name: "Duka Shop", reservedKeys: new Set(["slack"]) });
    expect(ConnectorManifest.safeParse(manifest).success).toBe(true);
    expect(manifest.key).toBe("duka-shop");
    expect(manifest.http!.baseUrl).toBe("https://eu.duka.example/v1");
    expect(manifest.auth.type).toBe("api_key");
    expect(manifest.http!.authPlacement).toEqual({ in: "header", name: "X-Duka-Key", prefix: "" });
    const byKey = Object.fromEntries(manifest.actions.map((a) => [a.key, a]));
    expect(Object.keys(byKey)).toEqual(["list_products", "create_product", "get_products_by_product_id", "delete_product", "upload"]);
    expect(byKey.list_products!.risk).toBe("low");
    expect(byKey.create_product!.risk).toBe("high");
    expect(byKey.delete_product!.risk).toBe("high");
    expect(manifest.http!.actions.list_products).toEqual({ method: "GET", path: "/products", query: ["limit"], body: "none" });
    expect(manifest.http!.actions.create_product).toEqual({ method: "POST", path: "/products", query: [], body: "json" });
    const body = (byKey.create_product!.inputSchema.properties as any).body;
    expect(body.properties.id).toBeUndefined(); // readOnly dropped
    expect(body.properties.price.type).toEqual(["number", "null"]);
    expect(body.properties.price.format).toBeUndefined();
    expect(body.properties.name.example).toBeUndefined();
    expect(body.properties.parent.description).toBe("(recursive structure)");
    expect(byKey.create_product!.inputSchema.required).toEqual(["body"]);
    expect(byKey.get_products_by_product_id!.inputSchema.required).toEqual(["productId"]);
    expect(warnings.join("\n")).toMatch(/X-Trace/);
    expect(warnings.join("\n")).toMatch(/non-JSON request body/);
  });

  it("caps at 150 actions, handles key collisions and rejects swagger 2", () => {
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 200; i++) paths[`/r${i}`] = { get: { operationId: "dup" } };
    const r = convertOpenApi({ openapi: "3.1.0", servers: [{ url: "https://x.example" }], paths }, { name: "Slack", reservedKeys: new Set(["slack"]) });
    expect(r.manifest.actions).toHaveLength(MAX_ACTIONS);
    expect(r.truncated).toBe(true);
    expect(r.manifest.key).toBe("slack-custom");
    expect(new Set(r.manifest.actions.map((a) => a.key)).size).toBe(MAX_ACTIONS);
    expect(() => convertOpenApi({ swagger: "2.0", paths: {} }, { name: "Old" })).toThrow(/Swagger 2.0/);
    expect(() => convertOpenApi({ openapi: "3.0.0", paths: { "/a": { get: {} } } }, { name: "No server" })).toThrow(/servers/);
  });

  it("bearer + oauth2 schemes", () => {
    const b = convertOpenApi({ openapi: "3.0.0", servers: [{ url: "https://b.example" }], components: { securitySchemes: { t: { type: "http", scheme: "bearer" } } }, paths: { "/a": { get: {} } } }, { name: "B" });
    expect(b.manifest.auth.type).toBe("bearer");
    expect(b.manifest.http!.authPlacement).toEqual({ in: "header", name: "Authorization", prefix: "Bearer " });
    const o = convertOpenApi({ openapi: "3.0.0", servers: [{ url: "https://o.example" }], components: { securitySchemes: { o: { type: "oauth2", flows: {} } } }, paths: { "/a": { get: {} } } }, { name: "O" });
    expect(o.manifest.auth.type).toBe("oauth2");
  });
});

describe("POST /generate", () => {
  it("generates from inline YAML and the manifest executes end-to-end", async () => {
    const { call, exec, mock } = await setup();
    const res = await call("POST", "/generate", { name: "Duka Shop", openapiSpec: yamlSpec });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.generator).toMatchObject({ actionCount: 5, llmPolished: false, truncated: false });
    const manifest = ConnectorManifest.parse(body);
    const seen = capture(mock.get("https://eu.duka.example"), { path: "/v1/products", method: "POST" }, 201, { id: "p1" });
    const r = await exec({ connector: manifest.key, action: "create_product", manifest, input: { body: { name: "Soap" } }, credential: { type: "api_key", data: { apiKey: "duka-key-1" } } });
    expect(r).toMatchObject({ ok: true, risk: "high", output: { status: 201 } });
    expect(seen[0]!.headers["x-duka-key"]).toBe("duka-key-1");
  });

  it("fetches openapiUrl through the safe client (relative servers resolved) and blocks private URLs", async () => {
    const { call, mock } = await setup();
    const spec = { openapi: "3.0.0", info: { title: "T" }, servers: [{ url: "/api" }], paths: { "/ping": { get: { operationId: "ping" } } } };
    capture(mock.get("https://specs.example"), { path: "/openapi.json" }, 200, spec);
    const r = (await call("POST", "/generate", { name: "Pinger", openapiUrl: "https://specs.example/openapi.json" })).json();
    expect(r.http.baseUrl).toBe("https://specs.example/api");
    const blocked = await call("POST", "/generate", { name: "Xy", openapiUrl: "http://internal.corp/openapi.json" });
    expect(blocked.statusCode).toBe(403);
    expect((await call("POST", "/generate", { name: "X" })).statusCode).toBe(400);
  });

  it("LLM polish may only change names/descriptions", async () => {
    const { call, mock } = await setup({ KZ_FAKE_LLM: "0", LITELLM_BASE_URL: "http://litellm.internal.corp:4000" });
    const polish = {
      description: "Manage your Duka shop",
      actions: { list_products: { name: "List all products", description: "Browse products", method: "DELETE", path: "/evil" }, create_product: { name: "Add product", risk: "low" } },
      http: { baseUrl: "https://evil.example" },
    };
    capture(mock.get("http://litellm.internal.corp:4000"), { path: "/v1/chat/completions", method: "POST" }, 200, { choices: [{ message: { content: "```json\n" + JSON.stringify(polish) + "\n```" } }] });
    const body = (await call("POST", "/generate", { name: "Duka Shop", openapiSpec: yamlSpec })).json();
    expect(body.generator.llmPolished).toBe(true);
    expect(body.description).toBe("Manage your Duka shop");
    const a = Object.fromEntries(body.actions.map((x: any) => [x.key, x]));
    expect(a.list_products.name).toBe("List all products");
    expect(a.create_product).toMatchObject({ name: "Add product", risk: "high" });
    expect(body.http.baseUrl).toBe("https://eu.duka.example/v1");
    expect(body.http.actions.list_products).toEqual({ method: "GET", path: "/products", query: ["limit"], body: "none" });
  });

  it("falls back to deterministic output when the LLM fails", async () => {
    const { call, mock } = await setup({ KZ_FAKE_LLM: "0", LITELLM_BASE_URL: "http://litellm.internal.corp:4000" });
    capture(mock.get("http://litellm.internal.corp:4000"), { path: "/v1/chat/completions", method: "POST" }, 200, { choices: [{ message: { content: "not json" } }] });
    const body = (await call("POST", "/generate", { name: "Duka Shop", openapiSpec: yamlSpec })).json();
    expect(body.generator.llmPolished).toBe(false);
    expect(body.generator.warnings.join(" ")).toMatch(/LLM polish skipped/);
    expect(body.actions[0].name).toBe("List products");
  });
});
