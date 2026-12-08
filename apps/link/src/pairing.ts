import { generateKeypair, normalizePairingCode } from "@kazini/link-core";
import { hostname } from "node:os";

export interface DeepLink { code: string; server: string | null }
/** kazini://pair?code=ABCD...&server=https://... or a bare code. Returns null for anything else, so a hostile link cannot do more than pair. */
export function parsePairInput(input: string): DeepLink | null {
  const s = input.trim();
  if (/^kazini:\/\//i.test(s)) {
    let u: URL; try { u = new URL(s); } catch { return null; }
    if (u.hostname !== "pair") return null;
    const code = normalizePairingCode(u.searchParams.get("code") ?? "");
    if (!code) return null;
    const server = u.searchParams.get("server");
    if (server && !/^https?:\/\//i.test(server)) return null;
    return { code, server };
  }
  const code = normalizePairingCode(s);
  return code ? { code, server: null } : null;
}

export interface PairResult { deviceId: string; deviceToken: string; serverPublicKey: string; wsUrl: string; apiBase: string; privateKey: string }
export async function pairDevice(o: { code: string; server: string; os: string; version: string; name?: string; fetchImpl?: typeof fetch }): Promise<PairResult> {
  const kp = generateKeypair();
  const f = o.fetchImpl ?? fetch;
  const res = await f(`${o.server.replace(/\/$/, "")}/v1/devices/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: o.code, name: o.name ?? hostname(), os: o.os, version: o.version, publicKey: kp.publicKey, tier: 1 }) });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: { message?: string } };
  if (!res.ok) throw new Error(body.error?.message ?? `Pairing failed (${res.status}). The code may have expired or been used.`);
  return { ...(body as unknown as Omit<PairResult, "privateKey">), privateKey: kp.privateKey };
}
