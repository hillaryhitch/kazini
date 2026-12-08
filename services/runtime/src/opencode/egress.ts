/**
 * Allow-list egress proxy for the sandboxed OpenCode process.
 * The process gets HTTP(S)_PROXY pointing here; only LiteLLM's host and OPENCODE_ALLOWED_HOSTS pass.
 * Honest limit: a proxy is advisory for a process that ignores proxy variables. Hard enforcement is a network
 * policy on the runtime container (egress to LiteLLM, this runtime and the allow-list only); see the README.
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";

export interface EgressProxy { url: string; blocked: string[]; allowed: string[]; stop(): Promise<void> }

const hostOf = (u: string): string => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } };

export function hostAllowed(host: string, allow: string[]): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return allow.some((a) => a === h || (a.startsWith("*.") && h.endsWith(a.slice(1))));
}

/**
 * `opts.upstream` (OPENCODE_UPSTREAM_PROXY, e.g. http://egress-proxy:3128) chains allowed requests through a corporate or
 * sidecar forward proxy. That is the hard-enforcement setup (docs/NETWORK-POLICY.md): the runtime container has no route to
 * the internet at all and the sidecar enforces the same allow-list at the network edge.
 */
export async function startEgressProxy(allow: string[], opts: { upstream?: string; direct?: string[] } = {}): Promise<EgressProxy> {
  const up0 = opts.upstream ? new URL(opts.upstream) : null;
  const via = (host: string) => (up0 && !(opts.direct ?? []).includes(host.toLowerCase()) ? up0 : null); // `direct` hosts (LiteLLM, on the internal network) skip the upstream proxy
  const blocked: string[] = [];
  const allowed: string[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const server: Server = createServer((req: IncomingMessage, res) => {
    const target = req.url ?? "";
    const host = hostOf(target);
    if (!host || !hostAllowed(host, allow)) { blocked.push(host || target.slice(0, 80)); res.writeHead(403, { "content-type": "text/plain" }); res.end("egress blocked by Kazini policy"); return; }
    allowed.push(host);
    const u = new URL(target);
    const headers = { ...req.headers }; delete headers["proxy-connection"];
    const upstream = via(host);
    const up = httpRequest(upstream
      ? { host: upstream.hostname, port: upstream.port || 80, path: target, method: req.method, headers }
      : { host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: req.method, headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
    up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  server.on("connect", (req, client, head) => {
    const [h, p] = (req.url ?? "").split(":");
    if (!h || !hostAllowed(h, allow)) { blocked.push(h ?? ""); client.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
    allowed.push(h);
    const ok = (up: import("node:net").Socket) => { client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); up.write(head); up.pipe(client); client.pipe(up); };
    const upstream = via(h);
    const up = upstream
      ? connect(Number(upstream.port) || 3128, upstream.hostname, () => {
          up.write(`CONNECT ${h}:${Number(p) || 443} HTTP/1.1\r\nHost: ${h}:${Number(p) || 443}\r\n\r\n`);
          let buf = "";
          const onData = (d: Buffer) => { buf += d.toString("latin1"); const end = buf.indexOf("\r\n\r\n"); if (end < 0) return; up.off("data", onData); if (/^HTTP\/1\.[01] 200/.test(buf)) ok(up); else { client.end("HTTP/1.1 403 Forbidden\r\n\r\n"); up.destroy(); } };
          up.on("data", onData);
        })
      : connect(Number(p) || 443, h, () => ok(up));
    up.on("error", () => client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    client.on("error", () => up.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    blocked, allowed,
    stop: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}
