import { MockAgent } from "undici";
import { describe, expect, it } from "vitest";
import { ConnectorError } from "../src/framework/errors.js";
import { HttpClient, parseRetryAfter } from "../src/http/client.js";
import { classifyAddress, embeddedIpv4, NetPolicy } from "../src/http/ssrf.js";
import { capture, fakeResolver, PUBLIC_IP } from "./helpers.js";

describe("classifyAddress", () => {
  it.each([
    ["10.1.2.3", "private"], ["172.16.0.1", "private"], ["172.31.255.255", "private"], ["192.168.1.1", "private"],
    ["127.0.0.1", "private"], ["0.0.0.0", "private"], ["100.64.0.1", "private"], ["169.254.1.1", "private"],
    ["169.254.169.254", "metadata"], ["100.100.100.200", "metadata"], ["224.0.0.1", "private"], ["255.255.255.255", "private"],
    ["::1", "private"], ["::", "private"], ["fe80::1", "private"], ["fd00::1", "private"], ["fc00::1", "private"],
    ["fd00:ec2::254", "metadata"], ["::ffff:127.0.0.1", "private"], ["::ffff:7f00:1", "private"], ["::ffff:169.254.169.254", "metadata"],
    ["64:ff9b::a00:1", "private"], ["2002:a00:1::", "private"], ["ff02::1", "private"],
    ["8.8.8.8", "public"], [PUBLIC_IP, "public"], ["2606:4700:4700::1111", "public"], ["::ffff:8.8.8.8", "public"], ["172.32.0.1", "public"],
  ])("%s -> %s", (ip, cls) => {
    expect(classifyAddress(ip)).toBe(cls);
  });

  it("extracts embedded IPv4", () => {
    expect(embeddedIpv4("::ffff:10.0.0.1")).toBe("10.0.0.1");
    expect(embeddedIpv4("2001:4860::1")).toBeNull();
  });
});

describe("NetPolicy", () => {
  it("blocks private resolutions unless allow-listed (host, wildcard, CIDR); metadata never", async () => {
    const strict = new NetPolicy({ resolver: fakeResolver });
    await expect(strict.resolveSafe("internal.corp")).rejects.toMatchObject({ code: "blocked" });
    await expect(strict.resolveSafe("rebind.example")).rejects.toMatchObject({ code: "blocked" });
    await expect(strict.resolveSafe("metadata.google.internal")).rejects.toMatchObject({ code: "blocked" });
    await expect(strict.resolveSafe("[::1]")).rejects.toMatchObject({ code: "blocked" });

    expect(await new NetPolicy({ resolver: fakeResolver, allowPrivateHosts: ["internal.corp"] }).resolveSafe("internal.corp")).toHaveLength(1);
    expect(await new NetPolicy({ resolver: fakeResolver, allowPrivateHosts: ["*.internal.corp"] }).resolveSafe("db.internal.corp")).toHaveLength(1);
    expect(await new NetPolicy({ resolver: fakeResolver, allowPrivateHosts: ["10.0.0.0/8"] }).resolveSafe("internal.corp")).toHaveLength(1);
    const wide = new NetPolicy({ resolver: fakeResolver, allowPrivateHosts: ["169.254.0.0/16", "169.254.169.254"] });
    await expect(wide.resolveSafe("169.254.169.254")).rejects.toMatchObject({ code: "blocked" });
  });

  it("rejects non-http schemes and URL credentials", async () => {
    const p = new NetPolicy({ resolver: fakeResolver });
    await expect(p.checkUrl(new URL("file:///etc/passwd"))).rejects.toMatchObject({ code: "blocked" });
    await expect(p.checkUrl(new URL("gopher://example.com/"))).rejects.toMatchObject({ code: "blocked" });
    await expect(p.checkUrl(new URL("https://u:p@example.com/"))).rejects.toMatchObject({ code: "blocked" });
    await expect(p.checkUrl(new URL("http://0x7f000001/"))).rejects.toMatchObject({ code: "blocked" });
  });

  it("lookup() only yields validated addresses (connect-time pinning)", async () => {
    const p = new NetPolicy({ resolver: fakeResolver });
    const ok = await new Promise((res) => p.lookup("example.com", { all: true }, (err: unknown, addrs: unknown) => res([err, addrs])));
    expect(ok).toEqual([null, [{ address: PUBLIC_IP, family: 4 }]]);
    const bad = await new Promise<unknown[]>((res) => p.lookup("internal.corp", {}, (...a: unknown[]) => res(a)));
    expect(bad[0]).toBeInstanceOf(ConnectorError);
  });
});

function client(mock: MockAgent, opts: Partial<ConstructorParameters<typeof HttpClient>[0]> = {}) {
  return new HttpClient({ policy: new NetPolicy({ resolver: fakeResolver }), timeoutMs: 2000, maxResponseBytes: 1024, retries: 2, dispatcher: mock, baseDelayMs: 1, ...opts });
}

describe("HttpClient", () => {
  it("re-checks every redirect hop and blocks private targets", async () => {
    const mock = new MockAgent();
    mock.disableNetConnect();
    mock.get("https://example.com").intercept({ path: "/start" }).reply(302, "", { headers: { location: "http://internal.corp/admin" } });
    await expect(client(mock).request({ url: "https://example.com/start" })).rejects.toMatchObject({ code: "blocked" });
  });

  it("follows at most 5 redirects", async () => {
    const mock = new MockAgent();
    mock.disableNetConnect();
    mock.get("https://example.com").intercept({ path: /\/r\d/ }).reply(302, "", { headers: { location: "/r1" } }).persist();
    await expect(client(mock).request({ url: "https://example.com/r0" })).rejects.toThrow(/Too many redirects/);
  });

  it("strips credentials on cross-origin redirects", async () => {
    const mock = new MockAgent();
    mock.disableNetConnect();
    mock.get("https://a.example").intercept({ path: "/x" }).reply(307, "", { headers: { location: "https://b.example/y" } });
    const seen = capture(mock.get("https://b.example"), { path: "/y" }, 200, { ok: 1 });
    await client(mock).request({ url: "https://a.example/x", headers: { authorization: "Bearer secret" } });
    expect(seen[0]!.headers.authorization).toBeUndefined();
  });

  it("retries idempotent requests on 503 honouring Retry-After, not POST", async () => {
    const mock = new MockAgent();
    mock.disableNetConnect();
    const pool = mock.get("https://api.example");
    pool.intercept({ path: "/g" }).reply(503, "busy", { headers: { "retry-after": "0" } });
    pool.intercept({ path: "/g" }).reply(429, "slow", { headers: { "retry-after": "0" } });
    pool.intercept({ path: "/g" }).reply(200, { done: true }, { headers: { "content-type": "application/json" } });
    const r = await client(mock).request({ url: "https://api.example/g" });
    expect(r.data).toEqual({ done: true });

    pool.intercept({ path: "/p", method: "POST" }).reply(503, "busy");
    await expect(client(mock).request({ url: "https://api.example/p", method: "POST", json: {} })).rejects.toMatchObject({ status: 503 });
  });

  it("does not wait for an excessive Retry-After", async () => {
    const mock = new MockAgent();
    mock.disableNetConnect();
    mock.get("https://api.example").intercept({ path: "/g" }).reply(429, { error: "rate" }, { headers: { "retry-after": "3600", "content-type": "application/json" } });
    await expect(client(mock).request({ url: "https://api.example/g" })).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("caps response size", async () => {
    const mock = new MockAgent();
    mock.disableNetConnect();
    mock.get("https://api.example").intercept({ path: "/big" }).reply(200, "x".repeat(5000));
    await expect(client(mock).request({ url: "https://api.example/big" })).rejects.toMatchObject({ code: "response_too_large" });
  });

  it("times out", async () => {
    const mock = new MockAgent();
    mock.disableNetConnect();
    mock.get("https://api.example").intercept({ path: "/slow" }).reply(200, "late").delay(500);
    await expect(client(mock, { timeoutMs: 50, retries: 0 }).request({ url: "https://api.example/slow" })).rejects.toMatchObject({ code: "timeout" });
  });

  it("parses Retry-After formats", () => {
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter(new Date(Date.now() + 5000).toUTCString())).toBeGreaterThan(3000);
    expect(parseRetryAfter("soon")).toBeUndefined();
  });
});
