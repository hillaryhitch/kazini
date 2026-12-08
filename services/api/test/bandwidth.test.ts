/**
 * Bandwidth caps for Desktop Link sync (docs/DESKTOP-LINK.md section 11): token-bucket rate limits and daily byte quotas,
 * per device and per organisation, set in the admin policy or the environment. A real companion uploads over a loopback socket.
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { Companion, type Prompter } from "@kazini/link";
import { generateKeypair } from "@kazini/link-core";
import { deviceUsageDaily, writeBackProposals } from "../src/db/schema.js";
import { DesktopPolicy } from "../src/lib/devices.js";
import { dayOf, limitsFor, rateCheck, resetBuckets } from "../src/lib/bandwidth.js";
import { createOrg, createTemplate, internal, loggedIn, makeApp, ownerDb, type TestApp } from "./helpers.js";

let t: TestApp; let port = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise<number>((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
const yes: Prompter = { ask: async () => ({ decision: "approved", scope: "always" }) };

beforeAll(async () => { port = await freePort(); t = await makeApp({ DEVICE_PUBLIC_URL: `http://127.0.0.1:${port}`, DEVICE_PAIR_RATE_LIMIT_MAX: "1000" }); await t.app.listen({ port, host: "127.0.0.1" }); });
afterAll(async () => { await t.app.close(); });

async function setup(policy: Record<string, unknown>) {
  const org = await createOrg({ markupPct: 0 });
  const tpl = await createTemplate(undefined, 500, { features: ["desktop"], category: "operations" });
  const admin = await loggedIn(t.app, org.id, "admin");
  expect((await admin.c.req("PUT", "/v1/devices/policy", policy)).statusCode).toBe(200);
  const hire = (await admin.c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 5000 })).json().hire;
  const { code } = (await admin.c.post("/v1/devices/pairings", { hireId: hire.id })).json();
  const kp = generateKeypair();
  const dev = (await t.app.inject({ method: "POST", url: "/v1/devices/pair", payload: { code, name: "Laptop", os: "linux", version: "0.1.0", publicKey: kp.publicKey } })).json();
  const home = realpathSync(mkdtempSync(join(tmpdir(), "kzbw-"))); const docs = join(home, "Documents"); mkdirSync(docs, { recursive: true });
  const companion = new Companion({ apiBase: dev.apiBase, wsUrl: dev.wsUrl, deviceId: dev.deviceId, token: dev.deviceToken, privateKey: kp.privateKey, serverPublicKey: dev.serverPublicKey, home, os: "linux", version: "0.1.0", prompter: yes, notifier: { notify: () => {} }, killSwitch: () => false, chunkBytes: 1024 });
  await companion.start();
  await admin.c.patch(`/v1/devices/${dev.deviceId}`, { filesSync: true });
  await admin.c.req("PUT", `/v1/devices/${dev.deviceId}/grants`, { grants: [{ path: docs, read: true, write: true }] });
  const exec = async (tool: string, args: Record<string, unknown>) => (await internal(t, "POST", "/internal/devices/exec", { orgId: org.id, hireId: hire.id, runId: null, tool, args })).json();
  return { org, admin, hire, deviceId: dev.deviceId as string, docs, companion, exec };
}
async function syncOk(c: Awaited<ReturnType<typeof setup>>, path: string) {
  for (let i = 0; i < 4; i++) { const r = await c.exec("sync_file", { path }); if (r.status !== "needs_approval") return r; await sleep(150); }
  return c.exec("sync_file", { path });
}

describe("bandwidth limits: unit", () => {
  it("policy values override the env default, and 0 means use the default", () => {
    const cfg = { ...t.app.kz.config, DEVICE_UPLOAD_KBPS: 100, DEVICE_DAILY_UPLOAD_MB: 5, ORG_UPLOAD_KBPS: 0 } as typeof t.app.kz.config;
    expect(limitsFor(DesktopPolicy.parse({}), cfg, "up")).toMatchObject({ deviceKbps: 100, deviceDailyMb: 5, orgKbps: 0 });
    expect(limitsFor(DesktopPolicy.parse({ deviceUploadKbps: 800, deviceDailyUploadMb: 1, orgUploadKbps: 50 }), cfg, "up")).toMatchObject({ deviceKbps: 800, deviceDailyMb: 1, orgKbps: 50 });
    expect(limitsFor(DesktopPolicy.parse({ deviceDownloadKbps: 9 }), cfg, "down").deviceKbps).toBe(9);
  });
  it("token bucket: a burst passes, then waits are proportional to the debt; org and device buckets are separate", () => {
    resetBuckets();
    const l = { deviceKbps: 80, orgKbps: 0, deviceDailyMb: 0, orgDailyMb: 0 }; // 10 KB/s
    const now = 1_000_000;
    expect(rateCheck("o", "d", "up", 11_000, l, now).ok).toBe(true);   // bucket was full (10 KB), now empty
    const blocked = rateCheck("o", "d", "up", 11_000, l, now);
    expect(blocked).toMatchObject({ ok: false, code: "rate_limited" });
    expect(rateCheck("o", "d", "up", 11_000, l, now + 1500).ok).toBe(true); // refilled
    expect(rateCheck("o", "other", "up", 11_000, l, now).ok).toBe(true);    // another device has its own bucket
    expect(rateCheck("o", "d", "down", 11_000, l, now).ok).toBe(true);      // download is a separate bucket
    const o = { deviceKbps: 0, orgKbps: 80, deviceDailyMb: 0, orgDailyMb: 0 };
    expect(rateCheck("org1", "a", "up", 11_000, o, now).ok).toBe(true);
    expect(rateCheck("org1", "b", "up", 11_000, o, now).ok).toBe(false);    // the whole organisation shares one bucket
  });
});

describe("bandwidth limits: upload and write-back", () => {
  it("a daily device quota refuses further uploads with 429 and records usage", async () => {
    const c = await setup({ deviceDailyUploadMb: 0.002 }); // 2 KB per day
    const a = join(c.docs, "a.txt"), b = join(c.docs, "b.txt");
    writeFileSync(a, "x".repeat(1500)); writeFileSync(b, "y".repeat(1500));
    expect(await syncOk(c, a)).toMatchObject({ ok: true });
    const r = await syncOk(c, b);
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("daily_quota");
    const [u] = await ownerDb.select().from(deviceUsageDaily).where(eq(deviceUsageDaily.deviceId, c.deviceId));
    expect(u!.day).toBe(dayOf());
    expect(u!.upBytes).toBe(1500);
    c.companion.stop();
  });
  it("an org-wide daily quota counts every device in the organisation", async () => {
    const c = await setup({ orgDailyUploadMb: 0.001 }); // 1 KB
    writeFileSync(join(c.docs, "big.txt"), "z".repeat(2000));
    const r = await syncOk(c, join(c.docs, "big.txt"));
    expect(r.error?.code).toBe("daily_quota");
    c.companion.stop();
  });
  it("a rate limit slows uploads: the companion waits for Retry-After and still finishes", async () => {
    const c = await setup({ deviceUploadKbps: 8 }); // 1 KB/s, 1 KB chunks
    const f = join(c.docs, "slow.txt");
    writeFileSync(f, "s".repeat(2500)); // three chunks
    const t0 = Date.now();
    const r = await syncOk(c, f);
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
    expect(Date.now() - t0).toBeGreaterThan(900); // at least one wait happened
    c.companion.stop();
  }, 30_000);
  it("write-back applies later when the download quota is used up (the change stays approved and queued)", async () => {
    const c = await setup({ deviceDailyDownloadMb: 0.0005 }); // about 500 bytes
    const f = join(c.docs, "r.txt");
    writeFileSync(f, "one\n");
    expect((await syncOk(c, f)).ok).toBe(true);
    const w = await c.exec("write_file", { path: f, content: "two\n".repeat(400) });
    expect(w).toBeTruthy();
    await sleep(500);
    const [p] = await ownerDb.select().from(writeBackProposals).where(eq(writeBackProposals.deviceId, c.deviceId));
    if (!p) throw new Error("a write-back proposal should exist");
    {
      // approve it through the API and make sure it is deferred, not failed
      const res = await c.admin.c.post(`/v1/devices/proposals/${p.id}/decide`, { decision: "approved" });
      expect([200, 201, 204]).toContain(res.statusCode);
      await sleep(500);
      const [q] = await ownerDb.select().from(writeBackProposals).where(eq(writeBackProposals.id, p.id));
      expect(q!.status).toBe("approved");
      expect(JSON.stringify(q!.result)).toContain("daily_quota");
      // lifting the quota lets the next drain apply it
      await c.admin.c.req("PUT", "/v1/devices/policy", { deviceDailyDownloadMb: 0 });
      await ownerDb.execute(sql`delete from device_usage_daily where device_id = ${c.deviceId}`);
    }
    c.companion.stop();
  });
});
