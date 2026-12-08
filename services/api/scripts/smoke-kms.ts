/**
 * Live smoke test for the KMS key provider against REAL AWS KMS, with YOUR credentials (default AWS credential chain).
 * Needs KMS_KEY_ID (CMK id/ARN/alias) and AWS_REGION. Uses a throw-away org id; nothing is stored. Exits 1 on any failure.
 * Checks: GenerateDataKey under the CMK; Decrypt round trip with the encryption context; Decrypt with another org's
 * context FAILS (the wrap is bound to org and version); Encrypt/Decrypt of a small payload; the CMK that wrapped it.
 */
import { randomUUID } from "node:crypto";
import { createAwsKmsApi, dataKeyContext } from "../src/lib/key-provider.js";

const cmk = process.env.KMS_KEY_ID;
const region = process.env.AWS_REGION ?? process.env.KMS_REGION;
if (!cmk || !region) { console.error("FAIL set KMS_KEY_ID and AWS_REGION (and AWS credentials)"); process.exit(2); }
let failed = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? "ok  " : "FAIL"} ${msg}`); if (!ok) failed++; };

const die = (e: unknown) => { console.error(`FAIL ${(e as Error)?.name ?? "error"}: ${(e as Error)?.message ?? e}`); process.exit(1); };
process.on("unhandledRejection", die); process.on("uncaughtException", die);
const kms = await createAwsKmsApi({ region, endpoint: process.env.KMS_ENDPOINT });
const org = randomUUID(), other = randomUUID();
const ctx = dataKeyContext(org, 1);

const dk = await kms.generateDataKey(cmk, ctx);
check(dk.plaintext.length === 32, "GenerateDataKey returns a 256-bit key");
check(dk.wrapped.length > 32, "the wrapped key is returned");
console.log(`info wrapped by ${dk.cmkId}`);
const back = await kms.decrypt(dk.wrapped, ctx);
check(back.equals(dk.plaintext), "Decrypt with the same encryption context returns the same key");
let rejected = false;
try { await kms.decrypt(dk.wrapped, dataKeyContext(other, 1)); } catch { rejected = true; }
check(rejected, "Decrypt with another org's context is refused");
rejected = false;
try { await kms.decrypt(dk.wrapped, dataKeyContext(org, 2)); } catch { rejected = true; }
check(rejected, "Decrypt with another key version's context is refused");
const sealed = await kms.encrypt(cmk, Buffer.from("kazini-smoke"), ctx);
check((await kms.decrypt(sealed, ctx)).toString() === "kazini-smoke", "Encrypt/Decrypt round trip");

console.log(failed ? `\n${failed} check(s) failed` : "\nKMS smoke: all checks passed");
process.exit(failed ? 1 : 0);
