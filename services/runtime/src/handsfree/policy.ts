/**
 * The command policy Handsfree's `pre_bash` hook asks before Freehand runs a command (docs/HANDSFREE.md).
 *
 * Freehand has ONE tool, bash, no sandbox and no approvals, so Kazini puts its own check in front of every command:
 *  - allow: the Kazini bridge (`freehand mcp call kazini <tool> '<json>'`), commands on the safe list, anything a human
 *    approved earlier, and (for auto-approved hires) any other command that passes the checks below;
 *  - deny: destructive commands, commands that reach outside the workspace or at Freehand's own state, other `freehand`
 *    sub-commands, privilege escalation, remote shells, "download and run";
 *  - ask: everything else (and any command that fetches from a host that is not allowed). An ask becomes a Kazini approval.
 *
 * This is a HEURISTIC over the command text. It stops the obvious, not a determined model (which can write a script and run
 * it). The enforced boundary is the container: non-root, ephemeral workspace, network allow-list (docs/NETWORK-POLICY.md).
 */
import { posix } from "node:path";

export const BRIDGE_SERVER = "kazini";

export interface PolicyContext {
  /** Absolute path of the run's workspace. Anything the command touches must be inside it (or on SAFE_PATHS). */
  workdir: string;
  /** Absolute paths that are off limits even if a prefix check would allow them (Freehand's home, the run's root). */
  forbidden: string[];
  autoApprove: boolean;
  /** Glob patterns (`ls *`) that never need approval. */
  shellAllow: string[];
  /** Exact commands a human approved in an earlier round. */
  approvedShell: string[];
  /** Hosts commands may fetch from without asking (LiteLLM is never a command target). */
  allowedHosts: string[];
  /** Hosts a human approved. */
  approvedHosts: string[];
}

export type Verdict =
  | { action: "allow"; why: string }
  | { action: "deny"; code: string; reason: string }
  | { action: "ask"; permission: "shell" | "webfetch"; resource: string; reason: string };

/** System locations a command may name (to run programs or read the standard library), never to write. */
const SAFE_PATHS = ["/usr/bin", "/usr/local/bin", "/bin", "/usr/lib", "/usr/share", "/lib", "/dev/null", "/dev/stdout", "/dev/stderr", "/dev/stdin"];

const DENY: Array<[RegExp, string, string]> = [
  [/(^|[\s;&|(`])(sudo|su|doas)\b/, "privilege", "Commands that change user are not allowed."],
  [/(^|[\s;&|(`])(ssh|scp|sftp|telnet|nc|ncat|netcat|socat)\b/, "remote_shell", "Remote shells and raw network tools are not allowed."],
  [/(^|[\s;&|(`])(mkfs[.\w]*|fdisk|parted|shutdown|reboot|halt|poweroff|mount|umount|chown|chgrp|iptables|nft|systemctl|service|crontab|at)\b/, "system", "System administration commands are not allowed."],
  [/(^|[\s;&|(`])dd\s/, "destructive", "dd is not allowed."],
  [/chmod\s+(-R\s+)?[0-7]*7[0-7]*7\b|chmod\s+(-R\s+)?a?\+[rwx]*w/, "destructive", "Making files world-writable is not allowed."],
  [/\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rRf][a-zA-Z]*\s+(-[a-zA-Z]+\s+)*(\/|~|\$HOME|\$\{HOME\}|\.\.|\*)(\s|$|\/)/, "destructive", "Recursive or forced deletes outside a named path in the workspace are not allowed."],
  [/(curl|wget|fetch)\b[^|;&\n]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/, "download_and_run", "Downloading and running code in one step is not allowed."],
  [/\b(base64|xxd|openssl\s+enc)\b[^|;&\n]*\|\s*(ba|z|da|k)?sh\b/, "obfuscated", "Decoding and running code is not allowed."],
  [/(^|[\s;&|(`])eval\b/, "eval", "eval is not allowed."],
  [/\/proc\/|\/sys\/|\bprintenv\b|\bFREEHAND_HOME\b|\.freehand\b|\bauth\.json\b|\/\.ssh\b|\/\.aws\b|\/\.kube\b|\/\.gnupg\b|\/etc\/(shadow|passwd|sudoers)|\.env\b/, "sensitive", "That reads state or credentials that belong to the platform, not to your task."],
];

interface Parsed { segments: string[]; tokens: string[][]; substitution: boolean; redirects: string[]; /** the command without here-document bodies */ visible: string }

/**
 * A small shell lexer: splits on unquoted `; && || | & newline`, understands quotes and backslashes, skips here-document
 * bodies (their text is data), and reports command substitution (`$(...)`, backticks, `<(...)`) which hides what runs.
 */
export function parseCommand(cmd: string): Parsed {
  const segments: string[] = [];
  const tokens: string[][] = [];
  const redirects: string[] = [];
  let seg = "", tok = "", toks: string[] = [];
  let sq = false, dq = false, substitution = false;
  const heredocs: Array<{ tag: string; strip: boolean }> = [];
  const skips: Array<[number, number]> = [];
  const pushTok = () => { if (tok !== "") { toks.push(tok); tok = ""; } };
  const pushSeg = () => { pushTok(); if (seg.trim() || toks.length) { segments.push(seg.trim()); tokens.push(toks); } seg = ""; toks = []; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (sq) { seg += c; if (c === "'") sq = false; else tok += c; continue; }
    if (c === "\\" && i + 1 < cmd.length) { seg += c + cmd[i + 1]; tok += cmd[i + 1]; i++; continue; }
    if (dq) {
      seg += c;
      if (c === '"') dq = false;
      else { tok += c; if ((c === "$" && cmd[i + 1] === "(") || c === "`") substitution = true; }
      continue;
    }
    if (c === "'") { sq = true; seg += c; tok += ""; if (tok === "") tok = ""; continue; }
    if (c === '"') { dq = true; seg += c; continue; }
    if (c === "`" || (c === "$" && cmd[i + 1] === "(") || ((c === "<" || c === ">") && cmd[i + 1] === "(")) { substitution = true; seg += c; tok += c; continue; }
    if (c === "\n") {
      pushSeg();
      // here-document bodies follow the line that opened them
      while (heredocs.length) {
        const h = heredocs.shift()!;
        let j = i + 1;
        for (; j <= cmd.length; ) {
          let e = cmd.indexOf("\n", j); if (e < 0) e = cmd.length;
          const line = cmd.slice(j, e);
          j = e + 1;
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.tag) break;
          if (e >= cmd.length) break;
        }
        skips.push([i + 1, Math.min(j, cmd.length)]);
        i = Math.min(j - 1, cmd.length);
      }
      continue;
    }
    if (c === ";" || c === "|" || c === "&") {
      if (c === "&" && cmd[i + 1] === ">") { seg += c; tok += c; continue; }
      pushSeg();
      if ((c === "|" || c === "&") && cmd[i + 1] === c) i++;
      continue;
    }
    if (c === "<" && cmd[i + 1] === "<" && cmd[i + 2] !== "<") {
      let j = i + 2; const strip = cmd[j] === "-"; if (strip) j++;
      while (cmd[j] === " ") j++;
      const m = /^(['"]?)([A-Za-z_][\w]*)\1/.exec(cmd.slice(j));
      if (m) { heredocs.push({ tag: m[2]!, strip }); seg += cmd.slice(i, j + m[0].length); i = j + m[0].length - 1; pushTok(); continue; }
    }
    if (c === " " || c === "\t") { seg += c; pushTok(); continue; }
    seg += c; tok += c;
  }
  pushSeg();
  // redirect targets: `> file`, `>> file`, `2> file`, `&> file`, `>file`
  for (const t of tokens) for (let k = 0; k < t.length; k++) {
    const x = t[k]!;
    const m = /^(?:\d*|&)(>>?)(.*)$/.exec(x);
    if (m) { const target = m[2] || t[k + 1]; if (target && !target.startsWith("&")) redirects.push(target); }
  }
  let visible = "", at = 0;
  for (const [a, b] of skips) { visible += cmd.slice(at, a); at = b; }
  visible += cmd.slice(at);
  return { segments, tokens, substitution, redirects, visible };
}

const globToRe = (g: string) => {
  const optional = / \*$/.test(g); // `sort *` also matches a bare `sort`
  const body = (optional ? g.slice(0, -2) : g).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp("^" + body + (optional ? "(?: .*)?" : "") + "$", "s");
};

function pathsIn(tokens: string[][], redirects: string[]): string[] {
  const out = new Set<string>(redirects);
  for (const t of tokens) for (const x of t) {
    const v = x.replace(/^(\d*|&)>>?/, "").replace(/^[A-Za-z_]+=/, ""); // strip redirects and NAME= prefixes
    if (!v) continue;
    if (v.startsWith("/") || v.startsWith("~") || v.startsWith("$HOME") || v.startsWith("${HOME}") || /(^|\/)\.\.(\/|$)/.test(v)) out.add(v);
  }
  return [...out];
}

const hostsIn = (text: string): string[] => {
  const hosts: string[] = [];
  for (const m of text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s/@'"]*@)?([^\s/:'"?#]+)/gi)) hosts.push(m[1]!.toLowerCase());
  for (const m of text.matchAll(/\bgit@([^\s:]+):/gi)) hosts.push(m[1]!.toLowerCase());
  return hosts;
};
const NETWORK_CMD = /(^|[\s;&|(`])(curl|wget|git\s+(clone|fetch|pull|push|remote)|pip3?\s+(install|download)|python3?\s+-m\s+pip|npm\s+(i|install|ci)|pnpm\s+(i|install|add)|yarn\s+(add|install)|apt(-get)?|brew|go\s+(get|install)|cargo\s+(install|fetch)|gem\s+install|composer\s+(require|install))\b/;

export const hostAllowed = (host: string, allow: string[]): boolean => allow.some((a) => a === host || (a.startsWith("*.") && host.endsWith(a.slice(1))) || (a.startsWith(".") && (host === a.slice(1) || host.endsWith(a))));

/** The bridge command: `freehand mcp call|tools kazini ...` with nothing chained after it. */
function bridgeCommand(p: Parsed): boolean {
  if (p.segments.length !== 1 || p.substitution) return false;
  const t = p.tokens[0] ?? [];
  const bin = t[0] ?? "";
  if (!(bin === "freehand" || bin.endsWith("/freehand"))) return false;
  if (t[1] !== "mcp" || (t[2] !== "call" && t[2] !== "tools") || t[3] !== BRIDGE_SERVER) return false;
  return !p.redirects.length;
}

export function classifyCommand(command: string, ctx: PolicyContext): Verdict {
  const cmd = command.trim();
  if (!cmd) return { action: "allow", why: "empty" };
  if (cmd.length > 20_000) return { action: "deny", code: "too_long", reason: "That command is too long. Write the content to a file in smaller steps." };
  const p = parseCommand(cmd);
  if (bridgeCommand(p)) return { action: "allow", why: "kazini bridge" };
  if (p.tokens.some((t) => t[0] === "freehand" || (t[0] ?? "").endsWith("/freehand"))) return { action: "deny", code: "harness", reason: "Only `freehand mcp call kazini <tool> '<json>'` is available; other freehand commands are not." };
  // here-document bodies are data (a report may mention /proc or .env); only the commands themselves are checked
  const visible = p.visible;
  for (const [re, code, reason] of DENY) if (re.test(visible)) return { action: "deny", code, reason };

  // Paths: everything must stay in the workspace (system locations may be named, to run programs).
  const wd = posix.resolve(ctx.workdir);
  const forbidden = ctx.forbidden.map((f) => posix.resolve(f));
  for (const raw of pathsIn(p.tokens, p.redirects)) {
    if (raw.startsWith("~") || raw.startsWith("$HOME") || raw.startsWith("${HOME}")) return { action: "deny", code: "path_outside", reason: "Home directories are not available. Work inside the workspace (the current directory)." };
    const abs = posix.resolve(wd, raw);
    if (forbidden.some((f) => abs === f || abs.startsWith(f + "/"))) return { action: "deny", code: "path_forbidden", reason: "That path belongs to the platform, not to your task." };
    const inside = abs === wd || abs.startsWith(wd + "/");
    const safe = SAFE_PATHS.some((s) => abs === s || abs.startsWith(s + "/"));
    if (!inside && !safe) return { action: "deny", code: "path_outside", reason: `${raw} is outside your workspace. Work only in the current directory.` };
    if (safe && !inside && p.redirects.includes(raw) && !/^\/dev\/(null|stdout|stderr)$/.test(abs)) return { action: "deny", code: "path_outside", reason: "You cannot write outside your workspace." };
  }

  // Network: hosts must be allowed or approved, otherwise a human decides.
  const approvedHosts = ctx.approvedHosts.map((h) => h.toLowerCase());
  // here-document bodies are data (a report may cite https://... sources); only what the shell itself runs is checked
  const hosts = hostsIn(visible);
  const net = NETWORK_CMD.test(visible) || hosts.length > 0;
  if (net) {
    const bad = hosts.filter((h) => !hostAllowed(h, [...ctx.allowedHosts, ...approvedHosts]));
    if (bad.length) return { action: "ask", permission: "webfetch", resource: `https://${bad[0]}`, reason: `This command reaches ${bad[0]}, which is not on the allowed list.` };
    // A network command with no host to approve (npm install, pip install...): the exact command is what a human approves.
    if (!hosts.length && NETWORK_CMD.test(visible) && !ctx.approvedShell.includes(cmd)) return { action: "ask", permission: "shell", resource: cmd.slice(0, 500), reason: `This command uses the network (${cmd.slice(0, 80)}) and needs approval.` };
  }

  if (ctx.autoApprove) return { action: "allow", why: "auto-approved agent" };
  if (ctx.approvedShell.includes(cmd)) return { action: "allow", why: "approved by a human" };
  const patterns = [...ctx.shellAllow, ...ctx.approvedShell].map(globToRe);
  const all = p.segments.length > 0 && !p.substitution && p.segments.every((s) => patterns.some((re) => re.test(s)));
  if (all) return { action: "allow", why: "safe list" };
  return { action: "ask", permission: "shell", resource: cmd.slice(0, 500), reason: `This command is not on the safe list: ${cmd.slice(0, 120)}` };
}
