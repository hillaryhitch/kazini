#!/usr/bin/env node
/**
 * Freehand `pre_bash` hook for Kazini. Usage (set by the runner in the run's config.json):
 *   node handsfree-hook.mjs <policy url> <token>
 * Reads Freehand's event JSON on stdin ({"event":"pre_bash","command":"..."}), asks the loopback policy server and exits
 * 0 to allow, 2 to block (the message on stderr goes to the model). Anything unexpected blocks: fail closed.
 */
import http from "node:http";

const [url, token] = process.argv.slice(2);
const block = (msg) => { process.stderr.write(`${msg}\n`); process.exit(2); };

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { raw += d; });
process.stdin.on("end", () => {
  let ev;
  try { ev = JSON.parse(raw); } catch { return block("Blocked: unreadable hook event."); }
  const command = typeof ev?.command === "string" ? ev.command : "";
  if (!command) return block("Blocked: no command in the hook event.");
  if (!url || !token) return block("Blocked: policy endpoint is not configured.");
  const body = JSON.stringify({ command });
  const req = http.request(url, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), authorization: `Bearer ${token}` }, timeout: 20000 }, (res) => {
    let data = "";
    res.setEncoding("utf8");
    res.on("data", (d) => { data += d; });
    res.on("end", () => {
      let v;
      try { v = JSON.parse(data); } catch { return block("Blocked: the policy service gave an unreadable answer."); }
      if (res.statusCode === 200 && v?.action === "allow") process.exit(0);
      block(String(v?.reason || "Blocked by Kazini policy."));
    });
  });
  req.on("timeout", () => { req.destroy(); block("Blocked: the policy service did not answer."); });
  req.on("error", () => block("Blocked: the policy service is unreachable."));
  req.end(body);
});
