#!/usr/bin/env node
/**
 * Fake device simulator for end-to-end tests: a real Companion (same code as the shipped app) with a scripted "person" who answers the native
 * dialogs. It pairs with a code, keeps its key in memory, works inside a temporary home directory, and prints READY when connected.
 *   node scripts/device-sim.mjs --server http://localhost:4010 --code ABCDEFGHJK --home /tmp/simhome [--deny delete,command] [--hold folder_access,egress] [--state FILE]
 * --deny: prompt kinds the simulated person declines. --hold: kinds whose dialog is left open, so the answer has to come from the web app.
 * --state: keep the device key and token in this (test-only) file so a restarted simulator reconnects as the same device, like a laptop coming back online.
 * Stop it by closing stdin or sending SIGTERM.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Companion, RulePrompter, pairDevice } from "../dist/index.js";

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const server = arg("--server"), code = arg("--code"), home = arg("--home"), stateFile = arg("--state");
const list = (n) => new Set((arg(n, "") || "").split(",").filter(Boolean));
const deny = list("--deny"), hold = list("--hold");
if (!server || !home || (!code && !(stateFile && existsSync(stateFile)))) { console.error("usage: device-sim.mjs --server URL --code CODE --home DIR [--deny kinds] [--hold kinds] [--state FILE]"); process.exit(2); }

let r;
if (stateFile && existsSync(stateFile)) r = JSON.parse(readFileSync(stateFile, "utf8"));
else { r = await pairDevice({ code, server, os: process.platform, version: "0.1.0-sim", name: "Simulated laptop" }); if (stateFile) writeFileSync(stateFile, JSON.stringify(r), { mode: 0o600 }); }
const rule = new RulePrompter((p) => (deny.has(p.kind) ? "rejected" : "approved"), "once");
const prompter = { asked: rule.asked, ask: (p) => (hold.has(p.kind) ? new Promise(() => {}) : rule.ask(p)) };
const c = new Companion({ apiBase: r.apiBase, wsUrl: r.wsUrl, deviceId: r.deviceId, token: r.deviceToken, privateKey: r.privateKey, serverPublicKey: r.serverPublicKey, home, os: process.platform, version: "0.1.0-sim", prompter, onLog: (l) => console.error(`[sim] ${l}`) });
await c.start();
console.log(`READY ${r.deviceId}`);
const stop = () => { c.stop(); process.exit(0); };
process.on("SIGTERM", stop); process.on("SIGINT", stop);
process.stdin.on("data", (d) => { if (/stop/.test(String(d))) stop(); }); process.stdin.on("end", stop);
