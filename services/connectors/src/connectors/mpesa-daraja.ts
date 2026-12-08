/**
 * Safaricom M-Pesa Daraja API.
 * Base URL from MPESA_ENV (sandbox | production). Access tokens are cached in memory per
 * consumer key (never returned to callers). Payment requests are never retried automatically.
 */
import { createHash } from "node:crypto";
import { action, credField, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { HttpStatusError } from "../http/client.js";
import { normalizeKePhone } from "./lib/util.js";

export const MPESA_BASE = { sandbox: "https://sandbox.safaricom.co.ke", production: "https://api.safaricom.co.ke" } as const;

const tokenCache = new Map<string, { token: string; expiresAt: number }>();
export function clearMpesaTokenCache(): void {
  tokenCache.clear();
}

function base(ctx: ActionContext): string {
  return MPESA_BASE[ctx.config.mpesaEnv];
}

/** Daraja timestamps are East Africa Time (UTC+3, no DST): yyyyMMddHHmmss. */
export function darajaTimestamp(now = new Date()): string {
  const t = new Date(now.getTime() + 3 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}${p(t.getUTCHours())}${p(t.getUTCMinutes())}${p(t.getUTCSeconds())}`;
}

async function getToken(ctx: ActionContext): Promise<{ token: string; expiresIn: number; cached: boolean }> {
  const key = credField(ctx, "consumerKey");
  const secret = credField(ctx, "consumerSecret");
  const cacheKey = createHash("sha256").update(`${ctx.config.mpesaEnv}:${key}:${secret}`).digest("hex");
  const hit = tokenCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return { token: hit.token, expiresIn: Math.floor((hit.expiresAt - Date.now()) / 1000), cached: true };
  const r = await ctx.http.request<{ access_token?: string; expires_in?: string | number }>({
    url: `${base(ctx)}/oauth/v1/generate`,
    query: { grant_type: "client_credentials" },
    headers: { authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}` },
    serviceName: "M-Pesa OAuth",
    responseType: "json",
  });
  const token = r.data.access_token;
  if (!token) throw new ConnectorError("upstream_error", "M-Pesa OAuth did not return an access token (check consumer key/secret)");
  const expiresIn = Number(r.data.expires_in ?? 3599);
  tokenCache.set(cacheKey, { token, expiresAt: Date.now() + Math.max(0, expiresIn - 60) * 1000 });
  return { token, expiresIn, cached: false };
}

async function daraja<T>(ctx: ActionContext, path: string, json: Record<string, unknown>): Promise<T> {
  const { token } = await getToken(ctx);
  const r = await ctx.http.request<T>({
    method: "POST",
    url: `${base(ctx)}${path}`,
    headers: { authorization: `Bearer ${token}` },
    json,
    serviceName: "M-Pesa Daraja",
    responseType: "json",
    retries: 0,
  });
  return r.data;
}

function stkPassword(ctx: ActionContext, shortcode: string, timestamp: string): string {
  return Buffer.from(`${shortcode}${credField(ctx, "passkey")}${timestamp}`).toString("base64");
}

const httpsUrl = (d: string) => s.str(d, { format: "uri", pattern: "^https://" });
const shortcodeOf = (ctx: ActionContext) => {
  const sc = credField(ctx, "shortcode");
  if (!/^\d{5,7}$/.test(sc)) throw new ConnectorError("invalid_input", "Shortcode must be 5-7 digits");
  return sc;
};

export default defineConnector({
  key: "mpesa-daraja",
  name: "M-Pesa (Daraja)",
  category: "payments",
  icon: "💸",
  description: "Safaricom M-Pesa Daraja: STK push (Lipa na M-Pesa Online), status queries and C2B URL registration. Environment from MPESA_ENV.",
  auth: {
    type: "custom",
    fields: [
      { key: "consumerKey", label: "Consumer key", secret: true },
      { key: "consumerSecret", label: "Consumer secret", secret: true },
      { key: "shortcode", label: "Business shortcode (paybill / store number)", secret: false },
      { key: "passkey", label: "Lipa na M-Pesa Online passkey (STK)", secret: true, optional: true },
      { key: "tillNumber", label: "Till number (Buy Goods STK, PartyB)", secret: false, optional: true },
      { key: "initiatorName", label: "Initiator username (transaction status)", secret: false, optional: true },
      { key: "securityCredential", label: "Encrypted initiator security credential", secret: true, optional: true },
    ],
  },
  actions: {
    get_access_token: action<Record<string, never>>(
      {
        name: "Verify credentials (OAuth token)",
        description: "Obtain an OAuth access token to verify the credentials. The token itself is never returned.",
        risk: "low",
        inputSchema: s.obj({}),
      },
      async (ctx) => {
        const t = await getToken(ctx);
        return { valid: true, environment: ctx.config.mpesaEnv, expiresIn: t.expiresIn, tokenPreview: `${t.token.slice(0, 4)}…`, cached: t.cached };
      },
    ),
    stk_push: action<{ phone: string; amount: number; accountReference: string; description?: string; callbackUrl: string; transactionType?: "CustomerPayBillOnline" | "CustomerBuyGoodsOnline" }>(
      {
        name: "STK push (request payment)",
        description: "Prompt a customer's phone to pay via M-Pesa (Lipa na M-Pesa Online). Result is delivered to callbackUrl.",
        risk: "high",
        inputSchema: s.obj(
          {
            phone: s.str("Customer phone, e.g. 0712345678 or 254712345678"),
            amount: s.int("Amount in KES (whole shillings)", { minimum: 1, maximum: 250000 }),
            accountReference: s.str("Account reference shown to customer", { minLength: 1, maxLength: 12 }),
            description: s.str("Transaction description", { maxLength: 13, default: "Payment" }),
            callbackUrl: httpsUrl("Public https URL that receives the result"),
            transactionType: s.str("PayBill or Buy Goods", { enum: ["CustomerPayBillOnline", "CustomerBuyGoodsOnline"], default: "CustomerPayBillOnline" }),
          },
          ["phone", "amount", "accountReference", "callbackUrl"],
        ),
      },
      async (ctx, i) => {
        const shortcode = shortcodeOf(ctx);
        const timestamp = darajaTimestamp();
        const phone = normalizeKePhone(i.phone);
        const type = i.transactionType ?? "CustomerPayBillOnline";
        const partyB = type === "CustomerBuyGoodsOnline" ? credField(ctx, "tillNumber") : shortcode;
        const d = await daraja<Record<string, string>>(ctx, "/mpesa/stkpush/v1/processrequest", {
          BusinessShortCode: shortcode,
          Password: stkPassword(ctx, shortcode, timestamp),
          Timestamp: timestamp,
          TransactionType: type,
          Amount: Math.round(i.amount),
          PartyA: phone,
          PartyB: partyB,
          PhoneNumber: phone,
          CallBackURL: i.callbackUrl,
          AccountReference: i.accountReference,
          TransactionDesc: i.description ?? "Payment",
        });
        if (d.ResponseCode !== "0") throw new ConnectorError("upstream_error", `M-Pesa rejected the STK push: ${d.ResponseDescription ?? d.errorMessage ?? "unknown error"}`);
        return { merchantRequestId: d.MerchantRequestID, checkoutRequestId: d.CheckoutRequestID, responseDescription: d.ResponseDescription, customerMessage: d.CustomerMessage };
      },
    ),
    stk_query: action<{ checkoutRequestId: string }>(
      {
        name: "STK push status",
        description: "Query the result of an STK push by CheckoutRequestID.",
        risk: "low",
        inputSchema: s.obj({ checkoutRequestId: s.str("CheckoutRequestID from stk_push", { minLength: 5 }) }, ["checkoutRequestId"]),
      },
      async (ctx, i) => {
        const shortcode = shortcodeOf(ctx);
        const timestamp = darajaTimestamp();
        try {
          const d = await daraja<Record<string, string>>(ctx, "/mpesa/stkpushquery/v1/query", {
            BusinessShortCode: shortcode,
            Password: stkPassword(ctx, shortcode, timestamp),
            Timestamp: timestamp,
            CheckoutRequestID: i.checkoutRequestId,
          });
          const code = String(d.ResultCode ?? "");
          const status = code === "0" ? "success" : code === "1032" ? "cancelled" : code === "1037" ? "timeout" : code === "" ? "pending" : "failed";
          return { status, resultCode: d.ResultCode ?? null, resultDesc: d.ResultDesc ?? null, merchantRequestId: d.MerchantRequestID, checkoutRequestId: d.CheckoutRequestID };
        } catch (e) {
          const data = e instanceof HttpStatusError ? (e.response.data as { errorCode?: string; errorMessage?: string }) : undefined;
          if (data?.errorCode === "500.001.1001") return { status: "pending", resultCode: null, resultDesc: data.errorMessage ?? "The transaction is being processed", checkoutRequestId: i.checkoutRequestId };
          throw e;
        }
      },
    ),
    transaction_status: action<{ transactionId: string; resultUrl: string; queueTimeoutUrl: string; remarks?: string; occasion?: string; identifierType?: "1" | "2" | "4" }>(
      {
        name: "Transaction status",
        description: "Request the status of an M-Pesa transaction by receipt number; the result is posted to resultUrl.",
        risk: "low",
        inputSchema: s.obj(
          {
            transactionId: s.str("M-Pesa receipt, e.g. OEI2AK4Q16", { pattern: "^[A-Z0-9]{8,12}$" }),
            resultUrl: httpsUrl("Result callback URL"),
            queueTimeoutUrl: httpsUrl("Timeout callback URL"),
            remarks: s.str("Remarks", { maxLength: 100, default: "Status check" }),
            occasion: s.str("Occasion", { maxLength: 100 }),
            identifierType: s.str("1=MSISDN, 2=Till, 4=Shortcode", { enum: ["1", "2", "4"], default: "4" }),
          },
          ["transactionId", "resultUrl", "queueTimeoutUrl"],
        ),
      },
      async (ctx, i) => {
        const d = await daraja<Record<string, string>>(ctx, "/mpesa/transactionstatus/v1/query", {
          Initiator: credField(ctx, "initiatorName"),
          SecurityCredential: credField(ctx, "securityCredential"),
          CommandID: "TransactionStatusQuery",
          TransactionID: i.transactionId,
          PartyA: shortcodeOf(ctx),
          IdentifierType: i.identifierType ?? "4",
          ResultURL: i.resultUrl,
          QueueTimeOutURL: i.queueTimeoutUrl,
          Remarks: i.remarks ?? "Status check",
          Occasion: i.occasion ?? "",
        });
        return { accepted: d.ResponseCode === "0", conversationId: d.ConversationID, originatorConversationId: d.OriginatorConversationID, responseDescription: d.ResponseDescription };
      },
    ),
    c2b_register_urls: action<{ confirmationUrl: string; validationUrl: string; responseType?: "Completed" | "Cancelled" }>(
      {
        name: "Register C2B URLs",
        description: "Register confirmation/validation URLs for customer-to-business payments on the shortcode.",
        risk: "high",
        inputSchema: s.obj(
          {
            confirmationUrl: httpsUrl("Confirmation URL"),
            validationUrl: httpsUrl("Validation URL"),
            responseType: s.str("Default action if validation URL is unreachable", { enum: ["Completed", "Cancelled"], default: "Completed" }),
          },
          ["confirmationUrl", "validationUrl"],
        ),
      },
      async (ctx, i) => {
        for (const u of [i.confirmationUrl, i.validationUrl]) {
          if (/mpesa|safaricom|exe|sql|query|cmd/i.test(new URL(u).pathname)) {
            throw new ConnectorError("invalid_input", "Daraja rejects C2B URLs containing keywords like M-Pesa, Safaricom, exe, sql, query or cmd");
          }
        }
        const d = await daraja<Record<string, string>>(ctx, "/mpesa/c2b/v1/registerurl", {
          ShortCode: shortcodeOf(ctx),
          ResponseType: i.responseType ?? "Completed",
          ConfirmationURL: i.confirmationUrl,
          ValidationURL: i.validationUrl,
        });
        return { registered: String(d.ResponseCode ?? "0") === "0", responseDescription: d.ResponseDescription ?? null, originatorConversationId: d.OriginatorCoversationID ?? d.OriginatorConversationID ?? null };
      },
    ),
  },
});
