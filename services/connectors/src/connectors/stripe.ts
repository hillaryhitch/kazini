import { randomUUID } from "node:crypto";
import { action, bearerToken, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { compact } from "./lib/util.js";

const API = "https://api.stripe.com/v1";

/** Stripe form encoding with bracket notation: {a:{b:1}, c:[x]} -> a[b]=1&c[0]=x */
export function stripeForm(obj: Record<string, unknown>, prefix = "", out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item, idx) => (item && typeof item === "object" ? stripeForm(item as Record<string, unknown>, `${key}[${idx}]`, out) : out.append(`${key}[${idx}]`, String(item))));
    else if (typeof v === "object") stripeForm(v as Record<string, unknown>, key, out);
    else out.append(key, String(v));
  }
  return out;
}

async function stripe<T>(ctx: ActionContext, method: "GET" | "POST", path: string, params: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  const key = bearerToken(ctx);
  if (!/^(sk|rk)_(test|live)_/.test(key)) throw new ConnectorError("invalid_input", "Stripe key must be a secret (sk_) or restricted (rk_) key");
  const form = stripeForm(params);
  const r = await ctx.http.request<T>({
    method,
    url: `${API}${path}`,
    headers: compact({ authorization: `Bearer ${key}`, "idempotency-key": method === "POST" ? idempotencyKey : undefined, "stripe-version": "2024-06-20" }) as Record<string, string>,
    query: method === "GET" ? Object.fromEntries(form) : undefined,
    form: method === "POST" ? form : undefined,
    idempotent: method === "GET" || Boolean(idempotencyKey),
    serviceName: "Stripe API",
  });
  return r.data;
}

export default defineConnector({
  key: "stripe",
  name: "Stripe",
  category: "payments",
  icon: "stripe",
  description: "Create payment links and inspect charges and balance in Stripe.",
  auth: { type: "bearer", fields: [{ key: "token", label: "Secret or restricted key (sk_/rk_)", secret: true }] },
  actions: {
    create_payment_link: action<{ priceId?: string; amount?: number; currency?: string; productName?: string; quantity?: number; redirectUrl?: string; metadata?: Record<string, string>; idempotencyKey?: string }>(
      {
        name: "Create payment link",
        description: "Create a shareable payment link for an existing price, or for an ad-hoc amount (creates a price).",
        risk: "high",
        inputSchema: s.obj(
          {
            priceId: s.str("Existing price id (price_…)"),
            amount: s.int("Amount in the smallest currency unit (e.g. cents)", { minimum: 1 }),
            currency: s.str("ISO currency, e.g. usd, kes", { pattern: "^[a-zA-Z]{3}$" }),
            productName: s.str("Product name for an ad-hoc price", { maxLength: 250 }),
            quantity: s.int("Quantity", { minimum: 1, default: 1 }),
            redirectUrl: s.str("Redirect after payment (https)", { format: "uri", pattern: "^https://" }),
            metadata: { type: "object", additionalProperties: { type: "string" }, maxProperties: 50 },
            idempotencyKey: s.str("Idempotency key (generated if omitted)", { maxLength: 255 }),
          },
        ),
      },
      async (ctx, i) => {
        const idem = i.idempotencyKey ?? randomUUID();
        let price = i.priceId;
        if (!price) {
          if (!i.amount || !i.currency || !i.productName) throw new ConnectorError("invalid_input", "Provide priceId, or amount + currency + productName");
          const p = await stripe<{ id: string }>(ctx, "POST", "/prices", { unit_amount: i.amount, currency: i.currency.toLowerCase(), product_data: { name: i.productName } }, `${idem}:price`);
          price = p.id;
        }
        const link = await stripe<Record<string, unknown>>(ctx, "POST", "/payment_links", {
          line_items: [{ price, quantity: i.quantity ?? 1 }],
          metadata: i.metadata,
          after_completion: i.redirectUrl ? { type: "redirect", redirect: { url: i.redirectUrl } } : undefined,
        }, idem);
        return { id: link.id, url: link.url, active: link.active, priceId: price, livemode: link.livemode };
      },
    ),
    list_charges: action<{ limit?: number; customer?: string; startingAfter?: string; createdGte?: number }>(
      {
        name: "List charges",
        description: "List recent charges.",
        risk: "low",
        inputSchema: s.obj({
          limit: s.int("Max", { minimum: 1, maximum: 100, default: 20 }),
          customer: s.str("Customer id (cus_…)"),
          startingAfter: s.str("Cursor: charge id"),
          createdGte: s.int("Only charges created at/after this unix time"),
        }),
      },
      async (ctx, i) => {
        const d = await stripe<{ data: Array<Record<string, unknown>>; has_more: boolean }>(ctx, "GET", "/charges", compact({ limit: i.limit ?? 20, customer: i.customer, starting_after: i.startingAfter, created: i.createdGte ? { gte: i.createdGte } : undefined }));
        return {
          charges: d.data.map((c) => ({
            id: c.id, amount: c.amount, amountRefunded: c.amount_refunded, currency: c.currency, status: c.status, paid: c.paid, refunded: c.refunded,
            customer: c.customer, description: c.description, receiptEmail: c.receipt_email, created: c.created, paymentIntent: c.payment_intent,
          })),
          hasMore: d.has_more,
        };
      },
    ),
    get_balance: action<Record<string, never>>(
      { name: "Get balance", description: "Retrieve available and pending balance.", risk: "low", inputSchema: s.obj({}) },
      async (ctx) => {
        const d = await stripe<{ available: unknown[]; pending: unknown[]; livemode: boolean }>(ctx, "GET", "/balance", {});
        return { available: d.available, pending: d.pending, livemode: d.livemode };
      },
    ),
  },
});
