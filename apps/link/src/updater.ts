/**
 * Auto-update with signature verification. A release manifest is JSON signed with the Kazini release key (Ed25519, detached over canonical JSON).
 * The companion only accepts a manifest signed by the public key it was installed with, never downgrades, honours a version pin, and checks
 * the sha256 of the artifact before it is used. Downloading and swapping the binary is left to the installer; this is the decision and verification.
 */
import { createHash } from "node:crypto";
import { canonicalJson, verifyBytes } from "@kazini/link-core";

export interface ReleaseManifest { version: string; releasedAt: string; artifacts: Array<{ os: string; arch: string; url: string; sha256: string; size: number }>; minVersion?: string; sig?: string }
const parts = (v: string) => v.split(".").map((n) => parseInt(n, 10) || 0);
export function compareVersions(a: string, b: string): number { const x = parts(a), y = parts(b); for (let i = 0; i < 3; i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d < 0 ? -1 : 1; } return 0; }

export function verifyManifest(m: ReleaseManifest, publicKey: string): boolean {
  if (!m.sig) return false;
  const { sig, ...rest } = m;
  return verifyBytes(canonicalJson(rest), sig, publicKey);
}
export type UpdateDecision = { update: false; reason: string } | { update: true; version: string; artifact: ReleaseManifest["artifacts"][number] };
export function decideUpdate(o: { current: string; manifest: ReleaseManifest; publicKey: string; os: string; arch: string; pin?: string }): UpdateDecision {
  if (!verifyManifest(o.manifest, o.publicKey)) return { update: false, reason: "The release manifest signature is not valid" };
  if (compareVersions(o.manifest.version, o.current) <= 0) return { update: false, reason: "Already up to date" };
  if (o.pin && compareVersions(o.manifest.version, o.pin) > 0) return { update: false, reason: `Pinned to ${o.pin}` };
  const artifact = o.manifest.artifacts.find((a) => a.os === o.os && a.arch === o.arch);
  if (!artifact) return { update: false, reason: "No build for this computer" };
  return { update: true, version: o.manifest.version, artifact };
}
export const sha256Of = (b: Buffer) => createHash("sha256").update(b).digest("hex");
export function verifyArtifact(bytes: Buffer, a: { sha256: string; size: number }): boolean { return bytes.length === a.size && sha256Of(bytes) === a.sha256; }
