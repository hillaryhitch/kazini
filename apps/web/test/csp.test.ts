import { describe, expect, it } from "vitest";
import { buildCsp, deviceOrigins } from "../src/lib/csp";

describe("runtime CSP", () => {
  it("adds the API origin and its websocket origin from the environment, nothing else", () => {
    const csp = buildCsp({ DEVICE_PUBLIC_URL: "https://api.example.com/v1" }, false);
    expect(csp).toContain("connect-src 'self' https://api.example.com wss://api.example.com;");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).toContain("frame-ancestors 'none'");
  });
  it("is the same-origin policy when nothing is set, and a different env gives a different policy (no rebuild)", () => {
    expect(buildCsp({}, false)).toContain("connect-src 'self';");
    expect(buildCsp({ DEVICE_PUBLIC_URL: "http://localhost:4010" }, false)).toContain("http://localhost:4010 ws://localhost:4010");
  });
  it("accepts extra origins, ignores malformed and non-http entries, and de-duplicates", () => {
    expect(deviceOrigins("https://a.test, not a url ftp://x.test javascript:alert(1) https://a.test")).toEqual(["https://a.test", "wss://a.test"]);
    expect(buildCsp({ DEVICE_PUBLIC_URL: "https://a.test", CSP_CONNECT_EXTRA: "https://b.test" }, false)).toContain("https://a.test wss://a.test https://b.test wss://b.test");
  });
  it("allows eval and websockets only in development", () => {
    expect(buildCsp({}, true)).toContain("'unsafe-eval'");
    expect(buildCsp({}, false)).not.toContain("ws:");
  });
});
