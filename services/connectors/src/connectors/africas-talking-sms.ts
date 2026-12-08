import { action, credField, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { assertE164, compact } from "./lib/util.js";

function at(ctx: ActionContext) {
  const username = credField(ctx, "username");
  const sandbox = username === "sandbox";
  return {
    username,
    base: sandbox ? "https://api.sandbox.africastalking.com" : "https://api.africastalking.com",
    headers: { apikey: credField(ctx, "apiKey"), accept: "application/json" },
  };
}

export default defineConnector({
  key: "africas-talking-sms",
  name: "Africa's Talking SMS",
  category: "communication",
  icon: "✉️",
  description: "Send SMS across Africa with Africa's Talking (username 'sandbox' uses the sandbox).",
  auth: {
    type: "api_key",
    fields: [
      { key: "username", label: "App username ('sandbox' for testing)", secret: false },
      { key: "apiKey", label: "API key", secret: true },
    ],
  },
  actions: {
    send_sms: action<{ to: string[]; message: string; from?: string; enqueue?: boolean }>(
      {
        name: "Send SMS",
        description: "Send an SMS to one or more numbers.",
        risk: "high",
        inputSchema: s.obj(
          {
            to: s.arr(s.str("E.164 number"), "Recipients, e.g. [+254712345678]", { minItems: 1, maxItems: 1000 }),
            message: s.str("Message", { minLength: 1, maxLength: 918 }),
            from: s.str("Registered sender id or short code"),
            enqueue: s.bool("Queue for bulk delivery"),
          },
          ["to", "message"],
        ),
      },
      async (ctx, i) => {
        const a = at(ctx);
        const r = await ctx.http.request<{ SMSMessageData?: { Message?: string; Recipients?: Array<Record<string, unknown>> } }>({
          method: "POST", url: `${a.base}/version1/messaging`, headers: a.headers, serviceName: "Africa's Talking API", responseType: "json",
          form: compact({ username: a.username, to: i.to.map((n) => assertE164(n)).join(","), message: i.message, from: i.from, enqueue: i.enqueue ? 1 : undefined }),
        });
        const data = r.data.SMSMessageData;
        if (!data) throw new ConnectorError("upstream_error", "Africa's Talking returned an unexpected response");
        const recipients = (data.Recipients ?? []).map((x) => ({ number: x.number, status: x.status, statusCode: x.statusCode, cost: x.cost, messageId: x.messageId }));
        const failed = recipients.filter((x) => Number(x.statusCode) >= 400 || !["Success", "Sent", "Queued"].includes(String(x.status)));
        return { summary: data.Message, recipients, sent: recipients.length - failed.length, failed: failed.length };
      },
    ),
    get_balance: action<Record<string, never>>(
      { name: "Get balance", description: "Get the account's airtime/SMS balance.", risk: "low", inputSchema: s.obj({}) },
      async (ctx) => {
        const a = at(ctx);
        const r = await ctx.http.request<{ UserData?: { balance?: string } }>({ url: `${a.base}/version1/user`, headers: a.headers, query: { username: a.username }, serviceName: "Africa's Talking API", responseType: "json" });
        return { balance: r.data.UserData?.balance ?? null };
      },
    ),
  },
});
