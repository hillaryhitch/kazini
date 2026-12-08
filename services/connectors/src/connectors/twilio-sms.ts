import { action, credField, credOptional, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { assertE164, compact, seg } from "./lib/util.js";

function twilio(ctx: ActionContext) {
  const user = credField(ctx, "username", "accountSid");
  const secret = credField(ctx, "password", "authToken");
  const accountSid = user.startsWith("SK") ? credField(ctx, "accountSid") : (credOptional(ctx, "accountSid") ?? user);
  if (!/^AC[0-9a-fA-F]{32}$/.test(accountSid)) throw new ConnectorError("invalid_input", "Account SID must look like AC followed by 32 hex characters");
  return {
    base: `https://api.twilio.com/2010-04-01/Accounts/${seg(accountSid, "accountSid")}`,
    headers: { authorization: `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}` },
  };
}

const shape = (m: Record<string, unknown>) => ({
  sid: m.sid, status: m.status, to: m.to, from: m.from, body: m.body, numSegments: m.num_segments,
  price: m.price, priceUnit: m.price_unit, errorCode: m.error_code, errorMessage: m.error_message, dateCreated: m.date_created, dateSent: m.date_sent,
});

export default defineConnector({
  key: "twilio-sms",
  name: "Twilio SMS",
  category: "communication",
  icon: "📱",
  description: "Send and look up SMS messages with Twilio.",
  auth: {
    type: "basic",
    fields: [
      { key: "username", label: "Account SID (or API key SID SK…)", secret: false },
      { key: "password", label: "Auth token (or API key secret)", secret: true },
      { key: "accountSid", label: "Account SID (required when using an API key)", secret: false, optional: true },
    ],
  },
  actions: {
    send_sms: action<{ to: string; body: string; from?: string; messagingServiceSid?: string; statusCallback?: string }>(
      {
        name: "Send SMS",
        description: "Send an SMS from a Twilio number or messaging service.",
        risk: "high",
        inputSchema: s.obj(
          {
            to: s.str("Recipient in E.164, e.g. +254712345678"),
            body: s.str("Message text", { minLength: 1, maxLength: 1600 }),
            from: s.str("Sender number (E.164) or alphanumeric sender id"),
            messagingServiceSid: s.str("Messaging service SID (MG…)", { pattern: "^MG[0-9a-fA-F]{32}$" }),
            statusCallback: s.str("Status callback URL (https)", { format: "uri", pattern: "^https://" }),
          },
          ["to", "body"],
        ),
      },
      async (ctx, i) => {
        if (!i.from && !i.messagingServiceSid) throw new ConnectorError("invalid_input", 'Provide "from" or "messagingServiceSid"');
        const t = twilio(ctx);
        const r = await ctx.http.request<Record<string, unknown>>({
          method: "POST", url: `${t.base}/Messages.json`, headers: t.headers, serviceName: "Twilio API",
          form: compact({ To: assertE164(i.to), Body: i.body, From: i.from, MessagingServiceSid: i.messagingServiceSid, StatusCallback: i.statusCallback }),
        });
        return shape(r.data);
      },
    ),
    get_message: action<{ sid: string }>(
      { name: "Get message", description: "Fetch the status of a message.", risk: "low", inputSchema: s.obj({ sid: s.str("Message SID (SM…/MM…)", { pattern: "^(SM|MM)[0-9a-fA-F]{32}$" }) }, ["sid"]) },
      async (ctx, i) => {
        const t = twilio(ctx);
        const r = await ctx.http.request<Record<string, unknown>>({ url: `${t.base}/Messages/${seg(i.sid)}.json`, headers: t.headers, serviceName: "Twilio API" });
        return shape(r.data);
      },
    ),
  },
});
