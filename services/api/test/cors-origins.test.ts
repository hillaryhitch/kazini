/** The API on a sibling (sub)domain of the web app: CORS origins, bearer uploads and the Cross-Origin-Resource-Policy are configurable (docs/DESKTOP-LINK.md section 11). */
import { afterAll, describe, expect, it } from "vitest";
import { makeApp, type TestApp } from "./helpers.js";

const apps: TestApp[] = [];
afterAll(async () => { for (const a of apps) await a.app.close(); });

const preflight = (t: TestApp, origin: string) => t.app.inject({ method: "OPTIONS", url: "/v1/devices/00000000-0000-4000-8000-000000000000/sync/files?path=/a&offset=0", headers: { origin, "access-control-request-method": "PUT", "access-control-request-headers": "authorization,content-type" } });

describe("api on a sibling subdomain", () => {
  it("allows the web origin and any listed extra origin, nobody else, and lets the bearer header and resume header through", async () => {
    const t = await makeApp({ WEB_ORIGIN: "https://app.example.com", CORS_EXTRA_ORIGINS: "https://admin.example.com/, https://other.example.org" }); apps.push(t);
    for (const o of ["https://app.example.com", "https://admin.example.com", "https://other.example.org"]) {
      const r = await preflight(t, o);
      expect(r.headers["access-control-allow-origin"], o).toBe(o);
      expect(String(r.headers["access-control-allow-headers"])).toMatch(/authorization/i);
      expect(r.headers["access-control-allow-credentials"]).toBe("true");
    }
    const bad = await preflight(t, "https://evil.example.net");
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
  });
  it("Cross-Origin-Resource-Policy is same-site by default and configurable", async () => {
    const a = await makeApp({}); apps.push(a);
    expect((await a.app.inject({ method: "GET", url: "/healthz" })).headers["cross-origin-resource-policy"]).toBe("same-site");
    const b = await makeApp({ API_CORP: "cross-origin" }); apps.push(b);
    expect((await b.app.inject({ method: "GET", url: "/healthz" })).headers["cross-origin-resource-policy"]).toBe("cross-origin");
  });
});
