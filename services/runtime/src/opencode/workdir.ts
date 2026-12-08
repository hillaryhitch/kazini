/**
 * Ephemeral per-run workspace. Everything OpenCode can write (project files, its database, caches, logs,
 * shell history, AGENTS.md) lives under one directory that is removed when the run ends, whatever the outcome.
 * Only files the run left in `out/` are read back (and saved as run artifacts) before the directory is deleted.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { join, relative } from "node:path";

export interface Workdir {
  root: string;
  /** cwd of the OpenCode process (the project). */
  work: string;
  /** Declared deliverables: files here become run artifacts. */
  out: string;
  dirs: { home: string; data: string; config: string; cache: string; state: string; tmp: string };
  destroy(): Promise<void>;
}

export async function createWorkdir(root: string, runId: string, prefix = "kz-oc"): Promise<Workdir> {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, `${prefix}-${runId.slice(0, 8)}-`));
  const w = {
    root: dir, work: join(dir, "work"), out: join(dir, "work", "out"),
    dirs: { home: join(dir, "home"), data: join(dir, "xdg", "data"), config: join(dir, "xdg", "config"), cache: join(dir, "xdg", "cache"), state: join(dir, "xdg", "state"), tmp: join(dir, "tmp") },
  };
  for (const d of [w.work, w.out, ...Object.values(w.dirs)]) await mkdir(d, { recursive: true, mode: 0o700 });
  return { ...w, destroy: () => rm(dir, { recursive: true, force: true, maxRetries: 3 }) };
}

/** Typed deliverables: a JSON file with one of these names becomes the artifact kind the web app renders (map, model, ...). */
export const TYPED_JSON: Record<string, "market-map" | "simulation" | "comparison" | "learning-plan"> = {
  "market-map.json": "market-map", "simulation.json": "simulation", "comparison.json": "comparison", "learning-plan.json": "learning-plan",
};
export interface CollectedFile { path: string; bytes: number; content: string; kind: "report" | "data" | "market-map" | "simulation" | "comparison" | "learning-plan" }
export interface Collected { files: CollectedFile[]; skipped: Array<{ path: string; reason: string }> }

const TEXT_EXT = /\.(md|markdown|txt|csv|tsv|json|ya?ml|html?|xml|log|py|js|mjs|ts|tsx|jsx|sql|sh|css|ini|toml|rs|go|java|c|h|cpp|rb|php)$/i;

/** Read the declared outputs: text files only, bounded count and size; links and anything outside `out/` are ignored. */
export async function collectOutputs(w: Pick<Workdir, "out">, opts: { maxFiles?: number; maxBytes?: number } = {}): Promise<Collected> {
  const maxFiles = opts.maxFiles ?? 20;
  const maxBytes = opts.maxBytes ?? 500_000;
  const files: CollectedFile[] = [];
  const skipped: Collected["skipped"] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let names: import("node:fs").Dirent[];
    try { names = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of names.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, e.name);
      const rel = relative(w.out, full);
      if (e.isSymbolicLink()) { skipped.push({ path: rel, reason: "symlink" }); continue; }
      if (e.isDirectory()) { if (depth < 4) await walk(full, depth + 1); else skipped.push({ path: rel, reason: "too deep" }); continue; }
      if (!e.isFile()) continue;
      if (files.length >= maxFiles) { skipped.push({ path: rel, reason: "too many files" }); continue; }
      if (!TEXT_EXT.test(e.name)) { skipped.push({ path: rel, reason: "not a text file" }); continue; }
      const st = await stat(full);
      if (st.size > maxBytes) { skipped.push({ path: rel, reason: "over 500KB" }); continue; }
      const content = await readFile(full, "utf8");
      if (!content.trim()) continue;
      let kind: CollectedFile["kind"] = "report";
      if (/\.json$/i.test(e.name)) { try { JSON.parse(content); kind = TYPED_JSON[e.name.toLowerCase()] ?? "data"; } catch { /* stays a report */ } }
      files.push({ path: rel, bytes: st.size, content, kind });
    }
  };
  await walk(w.out, 0);
  return { files, skipped };
}
