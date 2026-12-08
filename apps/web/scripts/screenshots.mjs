// Screenshots of the REAL app (signed in against the api), light and dark.
// Usage: node scripts/screenshots.mjs [baseUrl] [only=name1,name2] [themes=light,dark]
// Env: KZ_EMAIL / KZ_PASSWORD (default demo owner), KZ_MEMBER_EMAIL (default demo member). Mock mode is not used.
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const base = process.argv[2]?.startsWith("http") ? process.argv[2] : "http://localhost:3000";
const only = (process.argv.find((a) => a.startsWith("only="))?.slice(5) ?? "").split(",").filter(Boolean);
const themes = (process.argv.find((a) => a.startsWith("themes="))?.slice(7) ?? "light,dark").split(",");
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "screenshots");
mkdirSync(out, { recursive: true });
const PW = process.env.KZ_PASSWORD ?? "Kazini-Demo-2026!";
const want = (name) => !only.length || only.includes(name);

import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync as mkd, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
const browser = await chromium.launch();
// Email-first sign-in: work email -> Continue -> password -> Sign in.
const login = async (page, email) => {
  await page.goto(`${base}/login`);
  await page.getByLabel("Work email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Password").fill(PW);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${base}/`);
};
const api = (page, p) => page.evaluate(async (path) => (await fetch(`/api${path}`)).json(), p);
const shot = async (page, name, theme, opts = {}) => {
  await page.screenshot({ path: join(out, `${name}-${theme}.png`), fullPage: Boolean(opts.fullPage) });
  console.log("saved", `${name}-${theme}.png`);
};
const newCtx = async (theme, viewport = { width: 1440, height: 900 }, extra = {}) => {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, colorScheme: theme, ...extra });
  await ctx.addInitScript(([t]) => { localStorage.setItem("theme", t); }, [theme]);
  return ctx;
};
const watch = (page, theme) => {
  page.on("pageerror", (e) => console.error(`[${theme}] pageerror:`, e.message));
  page.on("console", (m) => { if (m.type() === "error") console.error(`[${theme}] console:`, m.text().slice(0, 300)); });
};

for (const theme of themes) {
  // ---- Sign-in page: desktop, then the password step, then mobile.
  if (want("login")) {
    const ctx = await newCtx(theme);
    const page = await ctx.newPage(); watch(page, theme);
    await page.goto(`${base}/login`); await page.waitForTimeout(800);
    await shot(page, "login", theme);
    await page.getByLabel("Work email").fill("grace@kazini.local");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByLabel("Password").waitFor(); await page.waitForTimeout(300);
    await shot(page, "login-password", theme);
    await ctx.close();
    const m = await newCtx(theme, { width: 390, height: 844 }, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    const mp = await m.newPage(); watch(mp, theme);
    await mp.goto(`${base}/login`); await mp.waitForTimeout(800);
    await shot(mp, "login-mobile", theme);
    await m.close();
  }

  // ---- Owner (admin) views.
  const ctx = await newCtx(theme);
  const page = await ctx.newPage(); watch(page, theme);
  await login(page, process.env.KZ_EMAIL ?? "owner@kazini.local");
  const cat = await api(page, "/v1/catalog/agents");
  const tpl = cat.items.find((t) => t.slug === "research-analyst") ?? cat.items[0];
  const divs = await api(page, "/v1/divisions");
  const div = divs.items[0];
  const wfs = await api(page, "/v1/workflows");
  const wf = wfs.items.find((w) => /Slack/.test(w.name)) ?? wfs.items[0];
  const runs = await api(page, "/v1/runs?kind=division&status=succeeded&limit=1");
  const hires = await api(page, "/v1/hires?limit=100");
  const hire = hires.items.find((h) => h.divisionId === null && /Atlas/.test(h.displayName)) ?? hires.items[0];

  // A hire that still needs a connection, and a division run with usage for several agents.
  let needsSetupHire = null;
  for (const h of hires.items.filter((x) => x.status !== "released").slice(0, 60)) { const st = await api(page, `/v1/hires/${h.id}/setup`).catch(() => null); if (st?.needsSetup) { needsSetupHire = h; break; } }
  let usageRun = null;
  for (const r of (await api(page, "/v1/runs?kind=division&limit=20")).items ?? []) { const d = await api(page, `/v1/runs/${r.id}`).catch(() => null); if ((d?.usage?.byAgent?.length ?? 0) > 1) { usageRun = r.id; break; } }
  const settingsWf = wfs.items.find((w) => /UI node settings/.test(w.name)) ?? null;
  const emailWf = wfs.items.find((w) => /E2E email flow/.test(w.name)) ?? null;

  const named = (n) => hires.items.find((h) => h.displayName.startsWith(n) && h.status !== "released");
  const anvil = named("Coder"), mentor = named("Teacher");
  const withArtifact = async (kind) => { for (const h of hires.items) { const a = await api(page, `/v1/hires/${h.id}/artifacts?kind=${kind}`); if (a.items?.length) return a.items[0]; } return null; };
  const mapArt = await withArtifact("market-map"), simArt = await withArtifact("simulation");
  const ocCat = await api(page, "/v1/catalog/agents?limit=50");
  const ocTpl = ocCat.items?.find((x) => x.slug === "coding-agent-ide") ?? null;
  let ocRun = null;
  for (const r of (await api(page, "/v1/runs?kind=agent&limit=50")).items ?? []) { const d = await api(page, `/v1/runs/${r.id}`).catch(() => null); if (d?.harness === "opencode" && (d.events?.length ?? 0) > 3) { ocRun = r.id; break; } }
  const shots = [
    { name: "catalogue-renamed", path: "/hire", wait: 1200, height: 1500 },
    ...(ocTpl ? [{ name: "agent-cv-opencode", path: `/hire/${ocTpl.id}`, wait: 1000, act: async (pg) => { await pg.getByTestId("harness-tag").first().waitFor(); } }] : []),
    ...(ocRun ? [{ name: "run-header-opencode", path: `/runs/${ocRun}`, wait: 1000, act: async (pg) => { await pg.getByTestId("harness-tag").first().waitFor(); } }] : []),
    ...(anvil ? [{ name: "ide-connect", path: `/team/${anvil.id}`, wait: 800, height: 1230, act: async (pg) => { await pg.getByRole("tab", { name: /Connect your IDE/ }).click(); await pg.getByTestId("ide-panel").waitFor(); await pg.waitForTimeout(900); } }] : []),
    ...(mentor ? [{ name: "teacher-lesson", path: `/team/${mentor.id}`, wait: 800, height: 1400, act: async (pg) => { await pg.getByTestId("learner-mode").waitFor(); await pg.waitForTimeout(900); } }] : []),
    ...(mapArt ? [{ name: "market-map", path: `/runs/${mapArt.runId}`, wait: 800, height: 1150, act: async (pg) => { await pg.getByTestId("market-map").waitFor(); await pg.waitForTimeout(500); } }] : []),
    ...(simArt ? [{ name: "simulation", path: `/runs/${simArt.runId}`, wait: 800, height: 1500, act: async (pg) => { await pg.getByTestId("simulation-view").waitFor(); } }] : []),
    { name: "connections", path: "/connections", wait: 1200 },
    ...(needsSetupHire ? [{ name: "needs-setup", path: `/team/${needsSetupHire.id}`, wait: 1200, height: 1100 }] : []),
    { name: "import-agent", path: "/hire", wait: 900, act: async (pg) => { await pg.getByRole("button", { name: /Import/ }).first().click(); await pg.waitForTimeout(700); } },
    { name: "division-builder", path: "/divisions/build", wait: 1200, height: 1300, act: async (pg) => { await pg.getByLabel("Division name").fill("Nairobi SME lending opportunity"); await pg.waitForTimeout(300); } },
    ...(usageRun ? [{ name: "usage-by-agent", path: `/runs/${usageRun}`, wait: 1200, act: async (pg) => { await pg.getByTestId("usage-by-agent").waitFor(); await pg.getByTestId("usage-by-agent").scrollIntoViewIfNeeded(); } }] : []),
    ...(emailWf ? [{ name: "workflow-builder", path: `/workflows/${emailWf.id}`, wait: 2000 }] : []),
    ...(settingsWf ? [
      { name: "node-settings-schedule", path: `/workflows/${settingsWf.id}`, wait: 1800, act: async (pg) => { await pg.getByLabel(/^Schedule: Every morning/).click(); await pg.getByLabel("Time", { exact: true }).waitFor(); await pg.waitForTimeout(500); } },
      { name: "node-settings-agent", path: `/workflows/${settingsWf.id}`, wait: 1800, act: async (pg) => { await pg.getByLabel(/^Hired agent: Brief|Brief/).first().click(); await pg.getByLabel("Maximum minutes").waitFor(); await pg.waitForTimeout(700); } },
      { name: "node-settings-connector", path: `/workflows/${settingsWf.id}`, wait: 1800, act: async (pg) => { await pg.getByLabel(/Log to HubSpot/).first().click(); await pg.getByTestId("node-connection").waitFor(); await pg.waitForTimeout(700); } },
      { name: "node-connect-here", path: `/workflows/${settingsWf.id}`, wait: 1800, act: async (pg) => { await pg.getByLabel(/Tell the customer/).first().click(); await pg.getByTestId("node-connection").getByRole("button", { name: /Connect here/ }).click(); await pg.getByRole("dialog").waitFor(); await pg.waitForTimeout(500); } },
    ] : []),
    { name: "admin-keys", path: "/settings?tab=api-keys", wait: 1500 },
    { name: "gateway-policy", path: "/settings?tab=gateway", wait: 1500 },
    { name: "home", path: "/" },
    { name: "admin-home", path: "/" },
    { name: "catalogue", path: "/hire" },
    { name: "agent-cv", path: `/hire/${tpl.id}` },
    { name: "team-member", path: `/team/${hire.id}` },
    { name: "division-org-chart", path: `/divisions/${div.id}`, wait: 1800 },
    { name: "workflow-studio", path: `/workflows/${wf.id}`, wait: 1800 },
    { name: "approvals", path: "/approvals" },
    { name: "admin-requests", path: "/approvals?tab=requests", wait: 1400 },
    { name: "run-timeline", path: `/runs/${runs.items[0]?.id}` },
    { name: "memory", path: "/memory" },
    { name: "memory-health", path: "/memory?tab=health" },
    { name: "billing", path: "/billing", wait: 1500 },
    { name: "settings", path: "/settings?tab=members" },
    { name: "settings-sso", path: "/settings?tab=sso", wait: 1200 },
    { name: "trail", path: "/trail" },
  ].filter((s) => want(s.name));
  for (const s of shots) {
    await page.setViewportSize({ width: 1440, height: s.height ?? 900 });
    await page.goto(base + s.path, { waitUntil: "networkidle" });
    await page.waitForTimeout(s.wait ?? 1000);
    if (s.act) await s.act(page);
    await shot(page, s.name, theme, { fullPage: s.fullPage });
  }
  await ctx.close();

  // ---- Member views: usage home, requests, catalogue with "Request this agent".
  const memberShots = [
    { name: "member-home", path: "/" },
    { name: "member-requests", path: "/requests", wait: 1200 },
    { name: "member-catalogue", path: "/hire" },
    { name: "member-billing", path: "/billing" },
  ].filter((s) => want(s.name));
  if (memberShots.length) {
    const mctx = await newCtx(theme);
    const mp = await mctx.newPage(); watch(mp, theme);
    await login(mp, process.env.KZ_MEMBER_EMAIL ?? "member@kazini.local");
    for (const s of memberShots) {
      await mp.goto(base + s.path, { waitUntil: "networkidle" });
      await mp.waitForTimeout(s.wait ?? 1000);
      await shot(mp, s.name, theme);
    }
    await mctx.close();
  }
}
// ---- Desktop Link: a connected simulated laptop with a question waiting and a proposal to review ----
if (want("devices") || want("pair")) {
  const apiBase = process.env.KZ_API ?? "http://localhost:4010";
  const home = mkdtempSync(join(tmpdir(), "kz-shot-")); const docs = join(home, "Documents"); mkd(docs);
  writeFileSync(join(docs, "budget.txt"), "Budget 2027\nMarketing: 120,000\n");
  const sctx = await newCtx("light"); const sp = await sctx.newPage(); watch(sp, "setup");
  await login(sp, process.env.KZ_EMAIL ?? "owner@kazini.local");
  const post = async (path, body) => { const t = (await api(sp, "/v1/auth/me")).csrfToken; return sp.evaluate(async ([p, b, c]) => (await fetch(`/api${p}`, { method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-kz-csrf": c }, body: JSON.stringify(b) })).json(), [path, body, t]); };
  const patch = async (path, body) => { const t = (await api(sp, "/v1/auth/me")).csrfToken; return sp.evaluate(async ([p, b, c]) => (await fetch(`/api${p}`, { method: "PATCH", credentials: "include", headers: { "content-type": "application/json", "x-kz-csrf": c }, body: JSON.stringify(b) })).json(), [path, body, t]); };
  const put = async (path, body) => { const t = (await api(sp, "/v1/auth/me")).csrfToken; return sp.evaluate(async ([p, b, c]) => (await fetch(`/api${p}`, { method: "PUT", credentials: "include", headers: { "content-type": "application/json", "x-kz-csrf": c }, body: JSON.stringify(b) })).json(), [path, body, t]); };
  const cat = await api(sp, "/v1/catalog/agents?limit=50");
  const tpl = cat.items.find((a) => a.title === "Desktop Assistant");
  const hire = ((await post("/v1/hires", { templateId: tpl.id, displayName: "Desk helper", budgetCapKes: 5000 })).hire);
  const pairing = await post("/v1/devices/pairings", { hireId: hire.id });
  let sim = null;
  try {
    const devId = await new Promise((resolve, reject) => {
      sim = spawn("node", [join(dirname(fileURLToPath(import.meta.url)), "../../link/scripts/device-sim.mjs"), "--server", apiBase, "--code", pairing.code, "--home", home, "--hold", "folder_access,egress,overwrite"], { stdio: ["pipe", "pipe", "ignore"] });
      let b = ""; sim.stdout.on("data", (d) => { b += d; const m = b.match(/READY (\S+)/); if (m) resolve(m[1]); }); setTimeout(() => reject(new Error("sim did not connect")), 20000);
    });
    await patch(`/v1/devices/${devId}`, { filesSync: true });
    await put(`/v1/devices/${devId}/grants`, { grants: [{ path: docs, read: true, write: true, delete: false, expiresAt: null }] });
    const task = (title) => post(`/v1/hires/${hire.id}/tasks`, { title, description: title, input: { file: join(docs, "budget.txt"), sync: join(docs, "budget.txt"), outFile: join(docs, "budget-notes.md") } });
    await task("Summarise the budget");
    await sp.waitForTimeout(6000);
    // approve the first round, leaving the next question and a proposal visible
    for (const x of (await api(sp, "/v1/devices/prompts")).prompts) await post(`/v1/devices/prompts/${x.id}/decide`, { decision: "approved", scope: "always" });
    await task("Summarise the budget again");
    await sp.waitForTimeout(8000);
    await sctx.close();
    for (const theme of themes) {
      const ctx = await newCtx(theme); const page = await ctx.newPage(); watch(page, theme);
      await login(page, process.env.KZ_EMAIL ?? "owner@kazini.local");
      if (want("devices")) {
        await page.goto(`${base}/devices`, { waitUntil: "networkidle" }); await page.waitForTimeout(1200);
        await shot(page, "devices", theme, { fullPage: true });
        const row = page.getByTestId("proposal-row").first();
        if (await row.count()) { await row.getByRole("button", { name: /Review|View/ }).click(); await page.waitForTimeout(800); await shot(page, "devices-proposal", theme); }
      }
      if (want("pair")) {
        await page.goto(`${base}/pair?code=${pairing.code}`, { waitUntil: "networkidle" }); await page.waitForTimeout(800);
        await shot(page, "pair", theme, { fullPage: true });
      }
      await ctx.close();
    }
  } finally { try { sim?.stdin.write("stop\n"); sim?.kill(); } catch { /* gone */ } rmSync(home, { recursive: true, force: true }); }
}

await browser.close();
