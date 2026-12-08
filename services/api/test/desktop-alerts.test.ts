/**
 * Desktop Link alerts and waiting (docs/DESKTOP-LINK.md sections 6 and 10): e-mail through a fake SMTP sink, web push through a local push service,
 * per-user preferences, rate limits, run-finished alerts (including offline work), and runs that pause on a pending question.
 */
import { createECDH, randomBytes } from "node:crypto";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import * as webpushNs from "web-push";
const webpush: typeof webpushNs = (webpushNs as unknown as { default?: typeof webpushNs }).default ?? webpushNs;
import { Companion, RulePrompter } from "@kazini/link";
import { publicPushEndpoint, setPushAgentForTests } from "../src/lib/notify.js";
import { generateKeypair } from "@kazini/link-core";
import { approvals, devicePrompts, notifications, pushSubscriptions, runs } from "../src/db/schema.js";
import { createOrg, createTemplate, internal, loggedIn, makeApp, ownerDb, type TestApp } from "./helpers.js";

let t: TestApp; let port = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => Promise<T | false | null | undefined> | T | false | null | undefined, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v as T; if (Date.now() > end) throw new Error("timed out waiting"); await sleep(40); }
}
const freePort = () => new Promise<number>((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });

/** A minimal SMTP server that keeps what it receives. */
function smtpSink() {
  const mails: Array<{ from: string; to: string[]; data: string }> = [];
  const srv = net.createServer((sock) => {
    let buf = ""; let inData = false; let cur = { from: "", to: [] as string[], data: "" };
    sock.write("220 sink ESMTP\r\n");
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      for (;;) {
        if (inData) { const i = buf.indexOf("\r\n.\r\n"); if (i < 0) return; cur.data = buf.slice(0, i); buf = buf.slice(i + 5); inData = false; mails.push(cur); cur = { from: "", to: [], data: "" }; sock.write("250 queued\r\n"); continue; }
        const i = buf.indexOf("\r\n"); if (i < 0) return;
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (/^(EHLO|HELO)/i.test(line)) sock.write("250 sink\r\n");
        else if (/^MAIL FROM/i.test(line)) { cur.from = line; sock.write("250 ok\r\n"); }
        else if (/^RCPT TO/i.test(line)) { cur.to.push(line.replace(/^RCPT TO:\s*<?|>?$/gi, "")); sock.write("250 ok\r\n"); }
        else if (/^DATA/i.test(line)) { inData = true; sock.write("354 go\r\n"); }
        else if (/^QUIT/i.test(line)) { sock.end("221 bye\r\n"); return; }
        else sock.write("250 ok\r\n");
      }
    });
  });
  return { mails, listen: () => new Promise<number>((r) => srv.listen(0, "127.0.0.1", () => r((srv.address() as net.AddressInfo).port))), close: () => srv.close() };
}
/** A stand-in push service over https with a throwaway self-signed certificate (web-push only speaks https). */
function pushSink(status = 201) {
  const dir = mkdtempSync(join(tmpdir(), "kzpush-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const cert = readFileSync(join(dir, "c.pem"));
  const hits: Array<{ headers: import("node:http").IncomingHttpHeaders; bytes: number }> = [];
  const state = { status };
  const srv = https.createServer({ key: readFileSync(join(dir, "k.pem")), cert }, (req, res) => { let n = 0; req.on("data", (d) => (n += d.length)); req.on("end", () => { hits.push({ headers: req.headers, bytes: n }); res.statusCode = state.status; res.end(); }); });
  setPushAgentForTests(new https.Agent({ ca: cert }));
  return { hits, state, listen: () => new Promise<number>((r) => srv.listen(0, "127.0.0.1", () => r((srv.address() as net.AddressInfo).port))), close: () => { setPushAgentForTests(undefined); srv.close(); } };
}

beforeAll(async () => {
  port = await freePort();
  t = await makeApp({ DEVICE_PUBLIC_URL: `http://127.0.0.1:${port}`, DEVICE_PAIR_RATE_LIMIT_MAX: "1000" });
  await t.app.listen({ port, host: "127.0.0.1" });
});
afterAll(async () => { await t.app.close(); });
const cfg = () => t.app.kz.config as unknown as Record<string, unknown>;

async function setup(o: { connect?: boolean } = {}) {
  const org = await createOrg({ markupPct: 0 });
  const tpl = await createTemplate(undefined, 500, { features: ["desktop"], category: "operations" });
  const admin = await loggedIn(t.app, org.id, "admin");
  const hire = (await admin.c.post("/v1/hires", { templateId: tpl.id, budgetCapKes: 5000 })).json().hire;
  const code = (await admin.c.post("/v1/devices/pairings", { hireId: hire.id })).json().code;
  const kp = generateKeypair();
  const dev = (await t.app.inject({ method: "POST", url: "/v1/devices/pair", payload: { code, name: "Laptop", os: "linux", version: "0.1.0", publicKey: kp.publicKey } })).json();
  const home = realpathSync(mkdtempSync(join(tmpdir(), "kzalert-"))); const docs = join(home, "Documents"); mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, "secret-plan.txt"), "TOP SECRET CONTENT");
  const prompter = new RulePrompter(() => "approved");
  const hold = { ask: () => new Promise<never>(() => {}) };
  const companion = new Companion({ apiBase: dev.apiBase, wsUrl: dev.wsUrl, deviceId: dev.deviceId, token: dev.deviceToken, privateKey: kp.privateKey, serverPublicKey: dev.serverPublicKey, home, os: "linux", version: "0.1.0", prompter: hold as never, chunkBytes: 64 });
  void prompter;
  if (o.connect !== false) await companion.start();
  const exec = async (tool: string, args: Record<string, unknown> = {}, runId: string | null = null) => (await internal(t, "POST", "/internal/devices/exec", { orgId: org.id, hireId: hire.id, runId, tool, args })).json();
  await admin.c.patch(`/v1/devices/${dev.deviceId}`, { machineControl: true, filesSync: true });
  const grant = (path: string) => admin.c.req("PUT", `/v1/devices/${dev.deviceId}/grants`, { grants: [{ path, read: true, write: true }] });
  await grant(docs);
  return { org, admin, hire, docs, home, deviceId: dev.deviceId, companion, exec, grant };
}
type Ctx = Awaited<ReturnType<typeof setup>>;
const notes = async (c: Ctx) => (await c.admin.c.get("/v1/devices/notifications")).json().notifications as Array<{ kind: string; title: string; body: string; link: string }>;
/** Ask for something that needs a first-access prompt in a fresh folder, which raises a "prompt" alert. */
async function raisePrompt(c: Ctx, name: string) {
  const dir = join(c.home, name); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "f.txt"), "x");
  await c.admin.c.req("PUT", `/v1/devices/${c.deviceId}/grants`, { grants: [{ path: c.docs, read: true }, { path: dir, read: true }] });
  return c.exec("read_file", { path: join(dir, "f.txt") });
}

describe("e-mail alerts (fake SMTP sink)", () => {
  it("sends a plain, content-free e-mail through SMTP, honours per-event preferences, and is rate limited", async () => {
    const sink = smtpSink(); const sp = await sink.listen();
    Object.assign(cfg(), { SMTP_HOST: "127.0.0.1", SMTP_PORT: sp, SMTP_SECURE: false, SMTP_FROM: "Kazini <alerts@kazini.test>", NOTIFY_EMAIL_PER_HOUR: 2 });
    try {
      const c = await setup();
      const prefs = (await c.admin.c.get("/v1/notifications/prefs")).json();
      expect(prefs.emailAvailable).toBe(true);
      expect(prefs.pushAvailable).toBe(false);
      expect(prefs.prefs.find((p: any) => p.event === "prompt")).toMatchObject({ inApp: true, email: true, push: true });
      expect((await raisePrompt(c, "a")).status).toBe("needs_approval");
      const m = await waitFor(() => sink.mails[0]);
      expect(m.data).toMatch(/Subject: \[Kazini\] Permission needed/);
      expect(m.data).toContain("alerts@kazini.test");
      expect(m.data).not.toContain("TOP SECRET");
      expect(m.data).toMatch(/\/devices/);
      expect(m.to[0]).toContain("@");
      // the person switches e-mail off for this event: nothing more arrives, the in-app alert still does
      const off = (await c.admin.c.req("PUT", "/v1/notifications/prefs", { prefs: [{ event: "prompt", inApp: true, email: false, push: false }] }));
      expect(off.statusCode).toBe(200);
      const before = sink.mails.length;
      await raisePrompt(c, "b");
      await sleep(400);
      expect(sink.mails.length).toBe(before);
      expect((await notes(c)).filter((n) => n.kind === "prompt").length).toBeGreaterThanOrEqual(2);
      // back on, with a limit of 2 an hour: the third e-mail is dropped, the in-app list still has it
      await c.admin.c.req("PUT", "/v1/notifications/prefs", { prefs: [{ event: "prompt", inApp: true, email: true, push: false }] });
      for (const n of ["c", "d", "e"]) await raisePrompt(c, n);
      await sleep(600);
      expect(sink.mails.length).toBe(before + 1); // one more allowed (limit 2 in total counting the first)
      expect((await notes(c)).filter((n) => n.kind === "prompt").length).toBeGreaterThanOrEqual(5);
      c.companion.stop();
    } finally { for (const k of ["SMTP_HOST", "SMTP_PORT", "SMTP_FROM", "NOTIFY_EMAIL_PER_HOUR"]) delete cfg()[k]; sink.close(); }
  });
  it("rejects a preference for an unknown event", async () => {
    const c = await setup({ connect: false });
    expect((await c.admin.c.req("PUT", "/v1/notifications/prefs", { prefs: [{ event: "weekly_digest", inApp: true, email: true, push: true }] })).statusCode).toBe(400);
  });
});

describe("web push (VAPID, local push service)", () => {
  it("delivers an encrypted push to a subscribed browser, and forgets a subscription the push service says is gone", async () => {
    const ps = pushSink(); const pp = await ps.listen();
    const keys = webpush.generateVAPIDKeys();
    Object.assign(cfg(), { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: "mailto:ops@kazini.test" });
    try {
      const c = await setup();
      const prefs = (await c.admin.c.get("/v1/notifications/prefs")).json();
      expect(prefs.pushAvailable).toBe(true);
      expect(prefs.vapidPublicKey).toBe(keys.publicKey);
      const ecdh = createECDH("prime256v1"); ecdh.generateKeys();
      const sub = { endpoint: `https://127.0.0.1:${pp}/push/abc`, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
      expect((await c.admin.c.post("/v1/notifications/push/subscribe", sub)).statusCode).toBe(200);
      expect((await c.admin.c.post("/v1/notifications/push/subscribe", { ...sub, endpoint: "http://evil.example/x" })).statusCode).toBe(400);
      expect(["https://push.example.com/a", "https://fcm.googleapis.com/fcm/send/x"].every(publicPushEndpoint)).toBe(true);
      expect(["https://127.0.0.1/a", "https://localhost/a", "https://10.0.0.5/a", "https://169.254.169.254/a", "https://192.168.1.1/a", "https://db/a", "http://push.example.com/a", "https://[::1]/a"].some(publicPushEndpoint)).toBe(false);
      await raisePrompt(c, "p1");
      const hit = await waitFor(() => ps.hits[0]);
      expect(hit.headers.authorization).toMatch(/^vapid /);
      expect(hit.headers["content-encoding"]).toBe("aes128gcm");
      expect(hit.bytes).toBeGreaterThan(50);
      // the push service answers 410 Gone: the subscription is removed
      ps.state.status = 410;
      await raisePrompt(c, "p2");
      await waitFor(async () => (await ownerDb.select().from(pushSubscriptions).where(eq(pushSubscriptions.orgId, c.org.id))).length === 0);
      c.companion.stop();
    } finally { for (const k of ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"]) delete cfg()[k]; ps.close(); }
  });
  it("refuses a subscription when push is not configured", async () => {
    const c = await setup({ connect: false });
    const r = await c.admin.c.post("/v1/notifications/push/subscribe", { endpoint: "https://push.example/x", keys: { p256dh: "x".repeat(30), auth: "y".repeat(12) } });
    expect(r.statusCode).toBe(400);
  });
});

describe("run alerts", () => {
  const run = async (c: Ctx, title: string) => (await c.admin.c.post(`/v1/hires/${c.hire.id}/tasks`, { title, description: title })).json().runId as string;
  const patchRun = (runId: string, body: Record<string, unknown>) => internal(t, "PATCH", `/internal/runs/${runId}`, body);
  it("tells the hirer when a desktop run finishes, with the summary and a link", async () => {
    const c = await setup();
    const runId = await run(c, "Summarise the budget");
    await patchRun(runId, { status: "running" });
    await patchRun(runId, { status: "succeeded", output: { summary: "Wrote the notes", result: "TOP SECRET CONTENT" } });
    const n = (await notes(c)).find((x) => x.kind === "run_finished")!;
    expect(n.title).toMatch(/finished "Summarise the budget"/);
    expect(n.body).toContain("Wrote the notes");
    expect(n.body).not.toContain("TOP SECRET");
    expect(n.link).toBe(`/runs/${runId}`);
    // the same status again does not alert twice
    await patchRun(runId, { status: "succeeded" });
    expect((await notes(c)).filter((x) => x.kind === "run_finished")).toHaveLength(1);
    c.companion.stop();
  });
  it("tells the hirer when a run fails, and says so when the computer was offline and changes are queued", async () => {
    const c = await setup();
    const runId = await run(c, "Tidy my folder");
    await patchRun(runId, { status: "failed", error: "The model returned nothing" });
    const f = (await notes(c)).find((x) => x.kind === "run_failed")!;
    expect(f.title).toMatch(/could not finish "Tidy my folder"/);
    expect(f.body).toContain("Reason: The model returned nothing");
    // offline: the work used server copies and left a proposal
    c.companion.stop();
    await waitFor(async () => !(await c.admin.c.get(`/v1/devices/${c.deviceId}`)).json().device.online);
    const r2 = await run(c, "Write notes while I am away");
    await ownerDb.execute(sql`insert into write_back_proposals (org_id, device_id, run_id, path, kind, new_sha256, sealed, diff, expires_at) values (${c.org.id}, ${c.deviceId}, ${r2}, '/x/notes.md', 'new', 'abc', '{"ciphertext":"x"}'::jsonb, '', now() + interval '1 day')`).catch(() => undefined);
    await patchRun(r2, { status: "succeeded", output: { summary: "Drafted the notes" } });
    const o = (await notes(c)).find((x) => x.kind === "run_finished" && /Write notes while/.test(x.title))!;
    expect(o.body).toContain("Your computer is offline");
  });
  it("a run needing input on a non-desktop approval alerts; a desktop question does not duplicate the permission alert", async () => {
    const c = await setup();
    const runId = await run(c, "Ask me something");
    await internal(t, "POST", "/internal/approvals", { orgId: c.org.id, runId, hireId: c.hire.id, action: { connector: "kazini", action: "ask_human", input: { question: "Which folder?" } }, reason: "q" });
    await patchRun(runId, { status: "waiting_approval" });
    expect((await notes(c)).some((x) => x.kind === "run_needs_input" && x.link === `/runs/${runId}`)).toBe(true);
    const r2 = await run(c, "Read the plan");
    await internal(t, "POST", "/internal/approvals", { orgId: c.org.id, runId: r2, hireId: c.hire.id, action: { connector: "desktop", action: "read_file", input: { promptIds: [] } }, reason: "q" });
    await patchRun(r2, { status: "waiting_approval" });
    expect((await notes(c)).some((x) => x.kind === "run_needs_input" && x.link === `/runs/${r2}`)).toBe(false);
    c.companion.stop();
  });
});

describe("a run waits on a pending question", () => {
  const waitingRun = async (c: Ctx, dirName: string) => {
    const runId = (await c.admin.c.post(`/v1/hires/${c.hire.id}/tasks`, { title: "Read it", description: "x" })).json().runId as string;
    await internal(t, "PATCH", `/internal/runs/${runId}`, { status: "running" });
    const dir = join(c.home, dirName); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "f.txt"), "x");
    await c.grant(dir);
    const r = await c.exec("read_file", { path: join(dir, "f.txt") }, runId);
    expect(r).toMatchObject({ ok: false, status: "needs_approval" });
    expect(r.promptIds.length).toBeGreaterThan(0);
    const ap = (await internal(t, "POST", "/internal/approvals", { orgId: c.org.id, runId, hireId: c.hire.id, action: { connector: "desktop", action: "read_file", input: { promptIds: r.promptIds } }, reason: "Waiting for the person" })).json();
    await internal(t, "PATCH", `/internal/runs/${runId}`, { status: "waiting_approval" });
    return { runId, approvalId: (ap.approvalId ?? ap.approval?.id ?? ap.id) as string, promptIds: r.promptIds as string[] };
  };
  const state = async (runId: string, approvalId: string) => ({
    run: (await ownerDb.select().from(runs).where(eq(runs.id, runId)))[0]!.status,
    approval: (await ownerDb.select().from(approvals).where(eq(approvals.id, approvalId)))[0]!.status,
  });
  it("stays paused while the question is open, and resumes (queued) when the person approves", async () => {
    const c = await setup();
    const w = await waitingRun(c, "w1");
    await sleep(300);
    expect(await state(w.runId, w.approvalId)).toEqual({ run: "waiting_approval", approval: "pending" });
    // answering only some of the questions keeps it waiting
    if (w.promptIds.length > 1) {
      await c.admin.c.post(`/v1/devices/prompts/${w.promptIds[0]}/decide`, { decision: "approved", scope: "always" });
      expect((await state(w.runId, w.approvalId)).approval).toBe("pending");
    }
    for (const id of w.promptIds) expect((await c.admin.c.post(`/v1/devices/prompts/${id}/decide`, { decision: "approved", scope: "always" })).statusCode).toBe(200);
    await waitFor(async () => (await state(w.runId, w.approvalId)).approval === "approved");
    expect((await state(w.runId, w.approvalId)).run).toBe("queued");
    // after the answer the same call goes through
    expect((await c.exec("read_file", { path: join(c.home, "w1", "f.txt") })).ok).toBe(true);
    c.companion.stop();
  });
  it("a decline resolves the wait as rejected so the run can finish without retrying", async () => {
    const c = await setup();
    const w = await waitingRun(c, "w2");
    expect((await c.admin.c.post(`/v1/devices/prompts/${w.promptIds[0]}/decide`, { decision: "rejected" })).statusCode).toBe(200);
    await waitFor(async () => (await state(w.runId, w.approvalId)).approval === "rejected");
    expect((await state(w.runId, w.approvalId)).run).toBe("queued");
    c.companion.stop();
  });
  it("a question nobody answers times out: the wait resolves as expired on the scheduler sweep", async () => {
    const c = await setup();
    const w = await waitingRun(c, "w3");
    await ownerDb.update(devicePrompts).set({ expiresAt: new Date(Date.now() - 1000) }).where(and(eq(devicePrompts.orgId, c.org.id), eq(devicePrompts.status, "pending")));
    const { purgeDevices } = await import("../src/lib/scheduler.js");
    await purgeDevices(t.app.kz);
    expect(await state(w.runId, w.approvalId)).toEqual({ run: "queued", approval: "expired" });
    c.companion.stop();
  });
  it("the question stays open for the configured time (default one hour)", async () => {
    const c = await setup();
    const w = await waitingRun(c, "w4");
    const [p] = await ownerDb.select().from(devicePrompts).where(eq(devicePrompts.id, w.promptIds[0]!));
    const mins = (p!.expiresAt.getTime() - Date.now()) / 60_000;
    expect(mins).toBeGreaterThan(55); expect(mins).toBeLessThan(61);
    c.companion.stop();
  });
});
void notifications;
