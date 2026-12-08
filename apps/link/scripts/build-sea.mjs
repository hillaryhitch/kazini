#!/usr/bin/env node
/**
 * Build a single-file Kazini Link executable with Node's Single Executable Applications support.
 *   1. esbuild bundles dist/cli.js and its dependencies into one CommonJS file.
 *   2. node --experimental-sea-config makes the blob.
 *   3. postject injects the blob into a copy of the node binary.
 *   4. Optional signing, only when the certificates exist in the environment (they are not in this repository):
 *        macOS:   KZ_MAC_IDENTITY="Developer ID Application: ..."  -> codesign --options runtime, then notarytool is up to the release job
 *        Windows: KZ_WIN_PFX + KZ_WIN_PFX_PASSWORD                  -> signtool sign /fd sha256 /tr <timestamp>
 *   5. Writes <out>/kazini-link-<os>-<arch>[.exe] and a .sha256 file. manifest.mjs signs the release manifest with the Ed25519 release key.
 */
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { copyFileSync, createReadStream, mkdirSync, rmSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(process.env.KZ_SEA_OUT ?? join(root, "release"));
const win = process.platform === "win32";
const name = `kazini-link-${process.platform}-${process.arch}${win ? ".exe" : ""}`;
rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });

if (!existsSync(join(root, "dist", "bin.js"))) throw new Error("Run `pnpm --filter @kazini/link build` first");
await build({ entryPoints: [join(root, "dist", "bin.js")], bundle: true, platform: "node", format: "cjs", target: "node22", outfile: join(out, "cli.cjs"), logLevel: "warning", define: { "import.meta.url": "__importMetaUrl" }, banner: { js: 'const __importMetaUrl = require("url").pathToFileURL(__filename).href;' } });
writeFileSync(join(out, "sea-config.json"), JSON.stringify({ main: join(out, "cli.cjs"), output: join(out, "sea.blob"), disableExperimentalSEAWarning: true }));
execFileSync(process.execPath, ["--experimental-sea-config", join(out, "sea-config.json")], { stdio: "inherit" });

const exe = join(out, name);
copyFileSync(process.execPath, exe); if (!win) chmodSync(exe, 0o755);
if (process.platform === "darwin") { try { execFileSync("codesign", ["--remove-signature", exe]); } catch { /* unsigned node build */ } }
const args = [exe, "NODE_SEA_BLOB", join(out, "sea.blob"), "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"];
if (process.platform === "darwin") args.push("--macho-segment-name", "NODE_SEA");
execFileSync(process.execPath, [join(root, "node_modules", "postject", "dist", "cli.js"), ...args], { stdio: "inherit" });

if (process.platform === "darwin" && process.env.KZ_MAC_IDENTITY) execFileSync("codesign", ["--sign", process.env.KZ_MAC_IDENTITY, "--options", "runtime", "--timestamp", exe], { stdio: "inherit" });
else if (win && process.env.KZ_WIN_PFX) execFileSync("signtool", ["sign", "/fd", "sha256", "/f", process.env.KZ_WIN_PFX, "/p", process.env.KZ_WIN_PFX_PASSWORD ?? "", "/tr", "http://timestamp.digicert.com", "/td", "sha256", exe], { stdio: "inherit" });
else console.warn("UNSIGNED build: no signing identity in the environment. Fine for development; real distribution needs an Apple Developer ID and a Windows code-signing certificate.");

const h = createHash("sha256"); await new Promise((r) => createReadStream(exe).on("data", (d) => h.update(d)).on("end", r));
writeFileSync(`${exe}.sha256`, `${h.digest("hex")}  ${name}\n`);
console.log(`built ${exe}`);
