/**
 * Network egress policy (SSRF protection).
 *
 * Every outbound connection made by a connector — HTTP, database, SMTP, S3, MCP — must resolve its
 * destination through NetPolicy. Addresses in private, loopback, link-local, CGNAT, multicast,
 * reserved, documentation and cloud-metadata ranges are refused unless the hostname or address is
 * listed in CONNECTOR_ALLOW_PRIVATE_HOSTS. Cloud metadata endpoints are refused unconditionally.
 *
 * The check is performed both before a request (nice error) and at socket connect time via a custom
 * `lookup` (closes the DNS-rebinding window: the address we validate is the address we connect to).
 */
import dns from "node:dns";
import net from "node:net";
import { ConnectorError } from "../framework/errors.js";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const defaultResolver: Resolver = async (hostname) => {
  const res = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return res.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
};

const V4_BLOCKED: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local (incl. metadata)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];

const V6_BLOCKED: Array<[string, number]> = [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["100::", 64], // discard-only
  ["2001::", 32], // Teredo tunnelling
  ["2001:db8::", 32], // documentation
  ["fc00::", 7], // unique local (incl. fd00::/8, AWS fd00:ec2::254)
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
];

/** Metadata endpoints: never reachable, even if allow-listed. */
const METADATA_ADDRESSES = new Set([
  "169.254.169.254", // AWS / GCP / Azure / OpenStack
  "169.254.170.2", // AWS ECS task metadata
  "169.254.169.253", // AWS DNS
  "100.100.100.200", // Alibaba Cloud
  "fd00:ec2::254", // AWS IMDS over IPv6
]);
const METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
  "instance-data",
  "instance-data.ec2.internal",
]);

function buildBlockList(): net.BlockList {
  const bl = new net.BlockList();
  for (const [a, p] of V4_BLOCKED) bl.addSubnet(a, p, "ipv4");
  for (const [a, p] of V6_BLOCKED) bl.addSubnet(a, p, "ipv6");
  return bl;
}
const BLOCKED = buildBlockList();

/** Expand an IPv6 address to 8 numeric hextets. Handles "::" and embedded dotted quads. */
export function expandIpv6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  const maybeV4 = s.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    if (!net.isIPv4(maybeV4)) return null;
    const o = maybeV4.split(".").map(Number) as [number, number, number, number];
    tail = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]];
    s = s.slice(0, lastColon + 1) + "0:0"; // placeholder, replaced below
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((h) => parseInt(h, 16)));
  const head = parse(halves[0] ?? "");
  const rest = halves.length === 2 ? parse(halves[1] ?? "") : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 && head.length !== 8) return null;
  if (fill < 0) return null;
  const out = [...head, ...new Array<number>(halves.length === 2 ? fill : 0).fill(0), ...rest];
  if (out.length !== 8 || out.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  if (tail.length) {
    out[6] = tail[0]!;
    out[7] = tail[1]!;
  }
  return out;
}

function v4FromHextets(a: number, b: number): string {
  return `${a >> 8}.${a & 0xff}.${b >> 8}.${b & 0xff}`;
}

/** If an IPv6 address embeds an IPv4 address (mapped, compatible, NAT64, 6to4), return it. */
export function embeddedIpv4(ip: string): string | null {
  const h = expandIpv6(ip);
  if (!h) return null;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
  // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (deprecated compatible)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0xffff || h5 === 0)) {
    if (h5 === 0 && h6 === 0) return null; // :: or ::1 etc — handled by the v6 list
    return v4FromHextets(h6, h7);
  }
  // 64:ff9b::/96 NAT64
  if (h0 === 0x64 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return v4FromHextets(h6, h7);
  // 2002::/16 6to4
  if (h0 === 0x2002) return v4FromHextets(h1, h2);
  return null;
}

export type AddressClass = "public" | "private" | "metadata";

export function classifyAddress(ip: string): AddressClass {
  const bare = ip.replace(/^\[|\]$/g, "");
  const fam = net.isIP(bare);
  if (fam === 0) return "private"; // not an IP: be safe
  if (fam === 4) {
    if (METADATA_ADDRESSES.has(bare)) return "metadata";
    return BLOCKED.check(bare, "ipv4") ? "private" : "public";
  }
  const h = expandIpv6(bare);
  if (!h) return "private";
  const canonical = h.map((x) => x.toString(16)).join(":");
  if (METADATA_ADDRESSES.has(compressIpv6(h)) || canonical === "fd00:ec2:0:0:0:0:0:254") return "metadata";
  const v4 = embeddedIpv4(bare);
  if (v4) return classifyAddress(v4);
  return BLOCKED.check(bare, "ipv6") ? "private" : "public";
}

function compressIpv6(h: number[]): string {
  return h.map((x) => x.toString(16)).join(":").replace(/(^|:)0(:0)+(:|$)/, "::");
}

interface CidrEntry {
  bl: net.BlockList;
}

export interface NetPolicyOptions {
  allowPrivateHosts?: string[];
  /** Extra trusted hostnames (e.g. the configured LiteLLM proxy). */
  trustedHosts?: string[];
  resolver?: Resolver;
}

export class NetPolicy {
  private readonly exactHosts = new Set<string>();
  private readonly suffixHosts: string[] = [];
  private readonly cidrs: CidrEntry[] = [];
  private readonly resolver: Resolver;

  constructor(opts: NetPolicyOptions = {}) {
    this.resolver = opts.resolver ?? defaultResolver;
    for (const raw of [...(opts.allowPrivateHosts ?? []), ...(opts.trustedHosts ?? [])]) {
      const entry = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
      if (!entry) continue;
      const [addr, prefix] = entry.split("/");
      if (addr && net.isIP(addr)) {
        const fam = net.isIP(addr) === 4 ? "ipv4" : "ipv6";
        const bits = prefix !== undefined ? Number(prefix) : fam === "ipv4" ? 32 : 128;
        const bl = new net.BlockList();
        bl.addSubnet(addr, bits, fam);
        this.cidrs.push({ bl });
      } else if (entry.startsWith("*.")) {
        this.suffixHosts.push(entry.slice(1)); // ".corp.example"
      } else {
        this.exactHosts.add(entry);
      }
    }
  }

  isHostAllowlisted(hostname: string): boolean {
    const h = hostname.toLowerCase().replace(/\.$/, "");
    if (this.exactHosts.has(h)) return true;
    return this.suffixHosts.some((s) => h.endsWith(s) && h.length > s.length);
  }

  isAddressAllowlisted(ip: string): boolean {
    const fam = net.isIP(ip);
    if (!fam) return false;
    return this.cidrs.some((c) => c.bl.check(ip, fam === 4 ? "ipv4" : "ipv6"));
  }

  private assertAddress(hostname: string, address: string): void {
    const cls = classifyAddress(address);
    if (cls === "public") return;
    if (cls === "metadata") {
      throw new ConnectorError("blocked", `Destination ${hostname} is a cloud metadata endpoint and is never allowed`);
    }
    if (this.isHostAllowlisted(hostname) || this.isAddressAllowlisted(address)) return;
    throw new ConnectorError(
      "blocked",
      `Destination ${hostname} resolves to a private or reserved address; add it to CONNECTOR_ALLOW_PRIVATE_HOSTS to allow it`,
    );
  }

  /** Resolve a hostname and verify every address is permitted. Returns the validated addresses. */
  async resolveSafe(hostnameRaw: string): Promise<ResolvedAddress[]> {
    const hostname = hostnameRaw.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!hostname) throw new ConnectorError("blocked", "Missing destination host");
    if (METADATA_HOSTNAMES.has(hostname)) {
      throw new ConnectorError("blocked", `Destination ${hostname} is a cloud metadata endpoint and is never allowed`);
    }
    const fam = net.isIP(hostname);
    if (fam) {
      this.assertAddress(hostname, hostname);
      return [{ address: hostname, family: fam === 6 ? 6 : 4 }];
    }
    let addrs: ResolvedAddress[];
    try {
      addrs = await this.resolver(hostname);
    } catch {
      throw new ConnectorError("upstream_error", `Could not resolve host ${hostname}`);
    }
    if (!addrs.length) throw new ConnectorError("upstream_error", `Could not resolve host ${hostname}`);
    for (const a of addrs) this.assertAddress(hostname, a.address);
    return addrs;
  }

  /** Validate a URL (scheme + destination). */
  async checkUrl(url: URL, allowedProtocols: string[] = ["http:", "https:"]): Promise<void> {
    if (!allowedProtocols.includes(url.protocol)) {
      throw new ConnectorError("blocked", `Protocol ${url.protocol} is not allowed`);
    }
    if (url.username || url.password) {
      throw new ConnectorError("blocked", "Credentials embedded in URLs are not allowed; use a connector credential");
    }
    await this.resolveSafe(url.hostname);
  }

  /**
   * A `lookup` implementation for net/tls/undici/http.Agent that only ever returns validated
   * addresses. This is what pins the connection to the checked address.
   */
  readonly lookup = (
    hostname: string,
    options: dns.LookupOptions | number | ((...a: unknown[]) => void),
    callback?: (...a: unknown[]) => void,
  ): void => {
    let opts: dns.LookupOptions = {};
    let cb = callback;
    if (typeof options === "function") cb = options as (...a: unknown[]) => void;
    else if (typeof options === "number") opts = { family: options };
    else if (options) opts = options;
    if (!cb) return;
    const done = cb;
    this.resolveSafe(hostname).then(
      (addrs) => {
        const fam = opts.family === 4 || opts.family === "IPv4" ? 4 : opts.family === 6 || opts.family === "IPv6" ? 6 : 0;
        const list = fam ? addrs.filter((a) => a.family === fam) : addrs;
        if (!list.length) {
          const err = Object.assign(new Error(`No permitted address for ${hostname}`), { code: "ENOTFOUND" });
          done(err);
          return;
        }
        if (opts.all) done(null, list);
        else done(null, list[0]!.address, list[0]!.family);
      },
      (err: unknown) => done(err),
    );
  };
}
