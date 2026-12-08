#!/usr/bin/env node
/** Create and sign a release manifest: node scripts/manifest.mjs <version> <baseUrl> <artifact>... with KZ_RELEASE_KEY (base64 PKCS8 Ed25519) in the environment. */
import { createHash, createPrivateKey, sign } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
const [version, baseUrl, ...files] = process.argv.slice(2);
if (!version || !baseUrl || !files.length || !process.env.KZ_RELEASE_KEY) { console.error("usage: KZ_RELEASE_KEY=... manifest.mjs <version> <baseUrl> <artifact>..."); process.exit(2); }
const canon = (v) => (v === null || typeof v !== "object" ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(canon).join(",")}]` : `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`);
const m = { version, releasedAt: new Date().toISOString(), artifacts: files.map((f) => { const [, os, arch] = basename(f).match(/^kazini-link-(\w+)-(\w+)/) ?? []; return { os, arch, url: `${baseUrl}/${basename(f)}`, sha256: createHash("sha256").update(readFileSync(f)).digest("hex"), size: statSync(f).size }; }) };
const key = createPrivateKey({ key: Buffer.from(process.env.KZ_RELEASE_KEY, "base64"), format: "der", type: "pkcs8" });
console.log(JSON.stringify({ ...m, sig: sign(null, Buffer.from(canon(m)), key).toString("base64") }, null, 2));
