import { beforeEach, describe, expect, it } from "vitest";
import { clearMpesaTokenCache, darajaTimestamp } from "../src/connectors/mpesa-daraja.js";
import { normalizeKePhone } from "../src/connectors/lib/util.js";
import { capture, setup } from "./helpers.js";

const cred = { type: "custom", data: { consumerKey: "ck_123456", consumerSecret: "cs_abcdef", shortcode: "174379", passkey: "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919", initiatorName: "testapi", securityCredential: "ENCRYPTEDCRED==" } };

describe("mpesa-daraja", () => {
  beforeEach(() => clearMpesaTokenCache());

  it("formats EAT timestamps and normalises Kenyan phones", () => {
    expect(darajaTimestamp(new Date("2026-01-31T22:15:09Z"))).toBe("20260201011509");
    expect(normalizeKePhone("0712345678")).toBe("254712345678");
    expect(normalizeKePhone("+254 110 123 456")).toBe("254110123456");
    expect(() => normalizeKePhone("0812")).toThrow();
  });

  it("STK push: OAuth token (cached), password, payload, sandbox base URL", async () => {
    const { exec, mock } = await setup();
    const pool = mock.get("https://sandbox.safaricom.co.ke");
    const tok = capture(pool, { path: "/oauth/v1/generate?grant_type=client_credentials" }, 200, { access_token: "tokABC123456", expires_in: "3599" });
    const stk = capture(pool, { path: "/mpesa/stkpush/v1/processrequest", method: "POST" }, 200, { MerchantRequestID: "m-1", CheckoutRequestID: "ws_CO_1", ResponseCode: "0", ResponseDescription: "Success. Request accepted for processing", CustomerMessage: "Success" });
    const r = await exec({ connector: "mpesa-daraja", action: "stk_push", input: { phone: "0712345678", amount: 10, accountReference: "INV-42", callbackUrl: "https://kazini.example/mpesa/cb" }, credential: cred });
    expect(r).toMatchObject({ ok: true, risk: "high", output: { checkoutRequestId: "ws_CO_1", merchantRequestId: "m-1" } });
    expect(tok[0]!.headers.authorization).toBe(`Basic ${Buffer.from("ck_123456:cs_abcdef").toString("base64")}`);
    const body = stk[0]!.json();
    expect(stk[0]!.headers.authorization).toBe("Bearer tokABC123456");
    expect(body).toMatchObject({ BusinessShortCode: "174379", TransactionType: "CustomerPayBillOnline", Amount: 10, PartyA: "254712345678", PartyB: "174379", PhoneNumber: "254712345678", CallBackURL: "https://kazini.example/mpesa/cb", AccountReference: "INV-42", TransactionDesc: "Payment" });
    expect(body.Timestamp).toMatch(/^\d{14}$/);
    expect(Buffer.from(body.Password, "base64").toString()).toBe(`174379${cred.data.passkey}${body.Timestamp}`);
    expect(JSON.stringify(r)).not.toContain("tokABC123456");

    // second call reuses the cached token (no new OAuth intercept registered)
    capture(pool, { path: "/mpesa/stkpushquery/v1/query", method: "POST" }, 200, { ResponseCode: "0", ResultCode: "1032", ResultDesc: "Request cancelled by user", CheckoutRequestID: "ws_CO_1" });
    expect(await exec({ connector: "mpesa-daraja", action: "stk_query", input: { checkoutRequestId: "ws_CO_1" }, credential: cred })).toMatchObject({ ok: true, output: { status: "cancelled", resultCode: "1032" } });
  });

  it("STK query reports pending while processing; payments never retried on 5xx", async () => {
    const { exec, mock } = await setup();
    const pool = mock.get("https://sandbox.safaricom.co.ke");
    capture(pool, { path: "/oauth/v1/generate?grant_type=client_credentials" }, 200, { access_token: "tokXYZ987654", expires_in: "3599" });
    capture(pool, { path: "/mpesa/stkpushquery/v1/query", method: "POST" }, 500, { requestId: "r", errorCode: "500.001.1001", errorMessage: "The transaction is being processed" });
    expect(await exec({ connector: "mpesa-daraja", action: "stk_query", input: { checkoutRequestId: "ws_CO_2" }, credential: cred })).toMatchObject({ ok: true, output: { status: "pending" } });
    const once = capture(pool, { path: "/mpesa/stkpush/v1/processrequest", method: "POST" }, 503, { errorCode: "503.001.01", errorMessage: "Service unavailable" });
    const r = await exec({ connector: "mpesa-daraja", action: "stk_push", input: { phone: "254712345678", amount: 5, accountReference: "A", callbackUrl: "https://kazini.example/cb" }, credential: cred });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("Service unavailable") });
    expect(once).toHaveLength(1);
  });

  it("rejects non-https callbacks and bad amounts", async () => {
    const { exec } = await setup();
    expect(await exec({ connector: "mpesa-daraja", action: "stk_push", input: { phone: "0712345678", amount: 10, accountReference: "A", callbackUrl: "http://x.example/cb" }, credential: cred })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await exec({ connector: "mpesa-daraja", action: "stk_push", input: { phone: "0712345678", amount: 0, accountReference: "A", callbackUrl: "https://x.example/cb" }, credential: cred })).toMatchObject({ ok: false, code: "invalid_input" });
  });

  it("transaction status + C2B register (production base URL from MPESA_ENV)", async () => {
    const { exec, mock } = await setup({ MPESA_ENV: "production" });
    const pool = mock.get("https://api.safaricom.co.ke");
    capture(pool, { path: "/oauth/v1/generate?grant_type=client_credentials" }, 200, { access_token: "tokPROD12345", expires_in: "3599" });
    const ts = capture(pool, { path: "/mpesa/transactionstatus/v1/query", method: "POST" }, 200, { ConversationID: "AG_1", OriginatorConversationID: "o1", ResponseCode: "0", ResponseDescription: "Accept the service request successfully." });
    expect(await exec({ connector: "mpesa-daraja", action: "transaction_status", input: { transactionId: "OEI2AK4Q16", resultUrl: "https://k.example/r", queueTimeoutUrl: "https://k.example/t" }, credential: cred })).toMatchObject({ ok: true, output: { accepted: true, conversationId: "AG_1" } });
    expect(ts[0]!.json()).toMatchObject({ Initiator: "testapi", SecurityCredential: "ENCRYPTEDCRED==", CommandID: "TransactionStatusQuery", TransactionID: "OEI2AK4Q16", PartyA: "174379", IdentifierType: "4" });
    const reg = capture(pool, { path: "/mpesa/c2b/v1/registerurl", method: "POST" }, 200, { OriginatorCoversationID: "x", ResponseCode: "0", ResponseDescription: "Success" });
    expect(await exec({ connector: "mpesa-daraja", action: "c2b_register_urls", input: { confirmationUrl: "https://k.example/confirm", validationUrl: "https://k.example/validate" }, credential: cred })).toMatchObject({ ok: true, output: { registered: true } });
    expect(reg[0]!.json()).toEqual({ ShortCode: "174379", ResponseType: "Completed", ConfirmationURL: "https://k.example/confirm", ValidationURL: "https://k.example/validate" });
    expect(await exec({ connector: "mpesa-daraja", action: "c2b_register_urls", input: { confirmationUrl: "https://k.example/mpesa/confirm", validationUrl: "https://k.example/v" }, credential: cred })).toMatchObject({ ok: false, code: "invalid_input" });
  });

  it("get_access_token never returns the token", async () => {
    const { exec, mock } = await setup();
    capture(mock.get("https://sandbox.safaricom.co.ke"), { path: "/oauth/v1/generate?grant_type=client_credentials" }, 200, { access_token: "verysecrettoken1", expires_in: "3599" });
    const r = await exec({ connector: "mpesa-daraja", action: "get_access_token", input: {}, credential: cred });
    expect(r).toMatchObject({ ok: true, output: { valid: true, environment: "sandbox", tokenPreview: "very…" } });
    expect(JSON.stringify(r)).not.toContain("verysecrettoken1");
  });
});
