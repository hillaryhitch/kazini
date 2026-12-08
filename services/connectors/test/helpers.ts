import { MockAgent, type Interceptable } from "undici";
import { loadConfig, type Config } from "../src/config.js";
import { buildServer } from "../src/server.js";
import type { Resolver } from "../src/http/ssrf.js";

export const TOKEN = "test-internal-token-0123456789abcdef";
export const ORG = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
export const PUBLIC_IP = "93.184.216.34";

export const fakeResolver: Resolver = async (host) => {
  if (host === "internal.corp" || host.endsWith(".internal.corp")) return [{ address: "10.0.0.5", family: 4 }];
  if (host === "rebind.example") return [{ address: PUBLIC_IP, family: 4 }, { address: "127.0.0.1", family: 4 }];
  if (host === "nxdomain.example") throw new Error("ENOTFOUND");
  return [{ address: PUBLIC_IP, family: 4 }];
};

export interface Captured {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  json(): any;
}

function normHeaders(h: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(h)) {
    for (let i = 0; i < h.length; i += 2) out[String(h[i]).toLowerCase()] = String(h[i + 1]);
  } else if (h && typeof h === "object") {
    for (const [k, v] of Object.entries(h as Record<string, unknown>)) out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  return out;
}

/** Intercept one request and capture what was sent. */
export function capture(
  pool: Interceptable,
  match: { path: string | RegExp | ((p: string) => boolean); method?: string },
  status: number,
  data: unknown,
  headers: Record<string, string> = { "content-type": "application/json" },
): Captured[] {
  const seen: Captured[] = [];
  pool
    .intercept({ path: match.path, method: match.method ?? "GET" })
    .reply((opts) => {
      const body = opts.body === undefined || opts.body === null ? "" : typeof opts.body === "string" ? opts.body : Buffer.from(opts.body as Uint8Array).toString("utf8");
      seen.push({ method: opts.method, path: opts.path, headers: normHeaders(opts.headers), body, json: () => JSON.parse(body) });
      return { statusCode: status, data: typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data), responseOptions: { headers } };
    });
  return seen;
}

export async function setup(env: Record<string, string> = {}) {
  const mock = new MockAgent();
  mock.disableNetConnect();
  const config: Config = loadConfig({ KZ_INTERNAL_TOKEN: TOKEN, KZ_FAKE_LLM: "1", MPESA_ENV: "sandbox", ...env });
  const { app, services } = await buildServer({ config, dispatcher: mock, resolver: fakeResolver, retryBaseDelayMs: 1, logger: false });
  const exec = async (body: Record<string, unknown>) => {
    const res = await app.inject({ method: "POST", url: "/execute", headers: { "x-kz-internal-token": TOKEN }, payload: { orgId: ORG, ...body } });
    return res.json() as { ok: boolean; output?: any; error?: string; code?: string; risk?: string };
  };
  const call = async (method: "GET" | "POST", url: string, payload?: unknown) => app.inject({ method, url, headers: { "x-kz-internal-token": TOKEN }, payload: payload as never });
  return { app, mock, exec, call, config, services };
}

export const bearer = (token = "tok_abcdefghijkl") => ({ type: "bearer", data: { token } });
export const oauth = (accessToken = "ya29.access-token-xyz") => ({ type: "oauth2", data: { accessToken } });
