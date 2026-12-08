/**
 * Path policy shared by the server (to pre-check) and the companion (the authority): normalisation, the built-in
 * deny-list, folder grants with separate read/write/delete rights, and symlink-safe resolution.
 * Paths are handled in a forward-slash form so the same rules run on macOS, Windows and Linux.
 */
export type Right = "read" | "write" | "delete";
export interface FolderGrant { path: string; read: boolean; write: boolean; delete: boolean; expiresAt?: string | null }
export interface PathEnv { home: string; caseInsensitive?: boolean }
export type Decision = { ok: true; path: string; grant: FolderGrant } | { ok: false; reason: "invalid" | "deny-list" | "no-grant" | "right" | "expired" | "symlink-escape"; detail: string };

const fwd = (p: string) => p.replace(/\\/g, "/");

/** Absolute, normalised path with forward slashes, no `.`/`..`, no trailing slash. Returns null if not absolute or malformed. */
export function normalizePath(input: string, env: PathEnv): string | null {
  if (typeof input !== "string" || input.length === 0 || input.length > 4096 || input.includes("\0")) return null;
  let p = fwd(input);
  if (p === "~" || p.startsWith("~/")) p = fwd(env.home) + p.slice(1);
  const drive = /^[A-Za-z]:\//.exec(p)?.[0] ?? "";
  if (!drive && !p.startsWith("/")) return null;
  const rest = p.slice(drive ? 2 : 0);
  const out: string[] = [];
  for (const seg of rest.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { out.pop(); continue; }
    out.push(seg);
  }
  const prefix = drive ? drive.slice(0, 2) : "";
  return `${prefix}/${out.join("/")}`.replace(/\/$/, "") || "/";
}

const key = (p: string, env: PathEnv) => (env.caseInsensitive ? p.toLowerCase() : p);
const within = (child: string, parent: string, env: PathEnv) => {
  const c = key(child, env), q = key(parent, env);
  return c === q || c.startsWith(q === "/" ? "/" : q + "/");
};

/** Folders (relative to home) that are never reachable, whatever the grants say. */
export const DENY_HOME_DIRS = [
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".config/gcloud", ".config/gh", ".docker", ".password-store", ".local/share/keyrings", ".mozilla",
  ".config/google-chrome", ".config/chromium", ".config/microsoft-edge", ".config/BraveSoftware", ".config/1Password", ".config/Bitwarden",
  "Library/Keychains", "Library/Application Support/Google/Chrome", "Library/Application Support/Microsoft Edge", "Library/Application Support/Firefox",
  "Library/Application Support/BraveSoftware", "Library/Application Support/1Password", "Library/Application Support/Bitwarden",
  "AppData/Local/Google/Chrome", "AppData/Local/Microsoft/Edge", "AppData/Roaming/Mozilla", "AppData/Roaming/Microsoft/Credentials",
  "AppData/Roaming/Microsoft/Protect", "AppData/Local/BraveSoftware", "AppData/Roaming/1Password", "AppData/Roaming/Bitwarden",
];
const DENY_FILES = [/^\.env($|\.(?!example$|sample$|template$))/i, /\.kdbx?$/i, /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i, /\.(pem|p12|pfx|ppk)$/i,
  /^\.(npmrc|netrc|git-credentials|pgpass)$/i, /^(credentials|application_default_credentials)\.json$/i, /^(terraform\.tfstate|\.terraformrc)$/i];
const DENY_ABS = ["/etc/shadow", "/etc/sudoers", "/etc/ssh", "/root", "/proc", "/sys", "/dev"];

export function isDenied(p: string, env: PathEnv): string | null {
  const home = normalizePath(env.home, env) ?? env.home;
  for (const d of DENY_HOME_DIRS) if (within(p, `${home}/${d}`, env)) return `~/${d}`;
  for (const d of DENY_ABS) if (within(p, d, env)) return d;
  const base = p.split("/").pop() ?? "";
  for (const re of DENY_FILES) if (re.test(base)) return `files like ${re.source}`;
  if (/\/(\.ssh|\.gnupg|\.aws)(\/|$)/.test(p)) return "credential folder";
  return null;
}

/** Decide whether `right` on the (already resolved) absolute `path` is allowed by `grants` at `now`. */
export function checkAccess(grants: FolderGrant[], path: string, right: Right, env: PathEnv, now = new Date()): Decision {
  const p = normalizePath(path, env);
  if (!p) return { ok: false, reason: "invalid", detail: "path must be absolute and well formed" };
  const denied = isDenied(p, env);
  if (denied) return { ok: false, reason: "deny-list", detail: `${denied} is never accessible` };
  let sawExpired = false, sawFolder = false;
  let best: FolderGrant | null = null;
  for (const g of grants) {
    const gp = normalizePath(g.path, env);
    if (!gp || !within(p, gp, env)) continue;
    sawFolder = true;
    if (g.expiresAt && new Date(g.expiresAt).getTime() <= now.getTime()) { sawExpired = true; continue; }
    if (!g[right]) continue;
    if (!best || gp.length > (normalizePath(best.path, env) ?? "").length) best = g;
  }
  if (best) return { ok: true, path: p, grant: best };
  if (sawExpired) return { ok: false, reason: "expired", detail: "the folder grant has expired" };
  return sawFolder ? { ok: false, reason: "right", detail: `this folder does not allow ${right}` } : { ok: false, reason: "no-grant", detail: "that path is not inside a granted folder" };
}

/** Resolve symlinks of the deepest existing ancestor (so new files in a symlinked dir are caught too). */
export async function resolveReal(p: string, env: PathEnv, realpath: (p: string) => Promise<string>): Promise<string | null> {
  const parts = p.split("/");
  const tail: string[] = [];
  while (parts.length > 1) {
    const cur = parts.join("/") || "/";
    try {
      const real = fwd(await realpath(cur));
      return normalizePath([real, ...tail.reverse()].join("/"), env);
    } catch { tail.push(parts.pop()!); }
  }
  return null;
}

/** Full check for a path on disk: normalise, check lexically, resolve symlinks, check again. A link out of a grant is refused. */
export async function authorizePath(grants: FolderGrant[], input: string, right: Right, env: PathEnv, realpath: (p: string) => Promise<string>, now = new Date()): Promise<Decision> {
  const lexical = normalizePath(input, env);
  if (!lexical) return { ok: false, reason: "invalid", detail: "path must be absolute and well formed" };
  const first = checkAccess(grants, lexical, right, env, now);
  if (!first.ok) return first;
  const real = await resolveReal(lexical, env, realpath);
  if (!real) return { ok: false, reason: "invalid", detail: "could not resolve the path" };
  if (real !== lexical) {
    const second = checkAccess(grants, real, right, env, now);
    if (!second.ok) return { ok: false, reason: second.reason === "deny-list" ? "deny-list" : "symlink-escape", detail: `the path resolves to ${real}, which is not allowed (${second.detail})` };
    return second;
  }
  return first;
}

/** "name (Kazini proposal).ext" for keep-both. */
export function keepBothName(path: string, label = "Kazini proposal"): string {
  const i = path.lastIndexOf("/");
  const dir = path.slice(0, i + 1), base = path.slice(i + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? `${dir}${base.slice(0, dot)} (${label})${base.slice(dot)}` : `${dir}${base} (${label})`;
}

/** Commands the companion runs without a prompt: exact program plus a conservative argument shape. */
export const DEFAULT_COMMAND_ALLOW = ["ls", "pwd", "cat", "head", "tail", "wc", "grep", "find", "sort", "uniq", "diff", "echo", "date", "git status", "git diff", "git log", "tree", "file", "stat"];
export function commandAllowed(cmd: string, allow: string[] = DEFAULT_COMMAND_ALLOW): boolean {
  if (/[;&|`$<>\n\r\\(){}]/.test(cmd)) return false; // no chaining, substitution or redirection
  const t = cmd.trim().replace(/\s+/g, " ");
  if (/\s(-exec|-execdir|-delete|-fprint|-ok)\b/.test(t) || /\bsed\b.*\s-i/.test(t)) return false;
  return allow.some((a) => t === a || t.startsWith(a + " "));
}
