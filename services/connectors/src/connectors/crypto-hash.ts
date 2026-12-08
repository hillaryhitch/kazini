import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";

const ALGS = ["sha256", "sha512", "sha384", "sha1", "md5", "sha3-256", "sha3-512"];
const ENC = ["hex", "base64", "base64url"] as const;
type Enc = (typeof ENC)[number];

function decodeInput(value: string, encoding: "utf8" | "base64" | "hex"): Buffer {
  return Buffer.from(value, encoding);
}

export default defineConnector({
  key: "crypto-hash",
  name: "Crypto & Encoding",
  category: "utility",
  icon: "🔐",
  description: "Hashes, HMAC signatures, UUIDs, random tokens and base64/hex encoding.",
  auth: { type: "none", fields: [] },
  actions: {
    hash: action<{ value: string; algorithm?: string; inputEncoding?: "utf8" | "base64" | "hex"; outputEncoding?: Enc }>(
      {
        name: "Hash",
        description: "Compute a digest (sha256 default). md5/sha1 are for checksums only.",
        risk: "low",
        inputSchema: s.obj(
          {
            value: s.str("Input", { maxLength: 10_000_000 }),
            algorithm: s.str("Algorithm", { enum: ALGS, default: "sha256" }),
            inputEncoding: s.str("Input encoding", { enum: ["utf8", "base64", "hex"], default: "utf8" }),
            outputEncoding: s.str("Output encoding", { enum: [...ENC], default: "hex" }),
          },
          ["value"],
        ),
      },
      async (_c, i) => ({ algorithm: i.algorithm ?? "sha256", digest: createHash(i.algorithm ?? "sha256").update(decodeInput(i.value, i.inputEncoding ?? "utf8")).digest(i.outputEncoding ?? "hex") }),
    ),
    hmac: action<{ value: string; key: string; algorithm?: string; outputEncoding?: Enc }>(
      {
        name: "HMAC",
        description: "Compute an HMAC signature (e.g. to sign or verify webhooks).",
        risk: "low",
        inputSchema: s.obj(
          { value: s.str("Message", { maxLength: 10_000_000 }), key: s.str("Secret key", { minLength: 1 }), algorithm: s.str("Algorithm", { enum: ["sha256", "sha512", "sha384", "sha1"], default: "sha256" }), outputEncoding: s.str("Output", { enum: [...ENC], default: "hex" }) },
          ["value", "key"],
        ),
      },
      async (_c, i) => ({ algorithm: i.algorithm ?? "sha256", signature: createHmac(i.algorithm ?? "sha256", i.key).update(i.value).digest(i.outputEncoding ?? "hex") }),
    ),
    uuid: action<{ count?: number }>(
      { name: "UUID", description: "Generate random v4 UUIDs.", risk: "low", inputSchema: s.obj({ count: s.int("How many", { minimum: 1, maximum: 100, default: 1 }) }) },
      async (_c, i) => ({ uuids: Array.from({ length: i.count ?? 1 }, () => randomUUID()) }),
    ),
    random_token: action<{ bytes?: number; encoding?: Enc }>(
      { name: "Random token", description: "Cryptographically secure random token.", risk: "low", inputSchema: s.obj({ bytes: s.int("Bytes", { minimum: 8, maximum: 256, default: 32 }), encoding: s.str("Encoding", { enum: [...ENC], default: "base64url" }) }) },
      async (_c, i) => ({ token: randomBytes(i.bytes ?? 32).toString(i.encoding ?? "base64url") }),
    ),
    encode: action<{ value: string; from?: "utf8" | "base64" | "base64url" | "hex"; to?: "utf8" | "base64" | "base64url" | "hex" }>(
      {
        name: "Encode / decode",
        description: "Convert between utf8, base64, base64url and hex.",
        risk: "low",
        inputSchema: s.obj({ value: s.str("Input", { maxLength: 10_000_000 }), from: s.str("From", { enum: ["utf8", "base64", "base64url", "hex"], default: "utf8" }), to: s.str("To", { enum: ["utf8", "base64", "base64url", "hex"], default: "base64" }) }, ["value"]),
      },
      async (_c, i) => {
        const from = i.from ?? "utf8";
        if (from === "hex" && !/^([0-9a-fA-F]{2})*$/.test(i.value)) throw new ConnectorError("invalid_input", "Invalid hex input");
        return { value: Buffer.from(i.value, from).toString(i.to ?? "base64") };
      },
    ),
  },
});
