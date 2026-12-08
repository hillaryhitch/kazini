import { action, credField, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import { compact } from "./lib/util.js";

const email = s.str(undefined, { format: "email" });
const emails = (d: string) => s.arr(email, d, { maxItems: 1000 });

export default defineConnector({
  key: "sendgrid",
  name: "SendGrid",
  category: "email",
  icon: "📨",
  description: "Send transactional email through Twilio SendGrid.",
  auth: { type: "api_key", fields: [{ key: "apiKey", label: "API key (SG.…)", secret: true }] },
  actions: {
    send_email: action<{ to: string[]; cc?: string[]; bcc?: string[]; from: string; fromName?: string; replyTo?: string; subject: string; text?: string; html?: string; templateId?: string; dynamicTemplateData?: Record<string, unknown>; categories?: string[] }>(
      {
        name: "Send email",
        description: "Send an email (text/HTML or a dynamic template).",
        risk: "high",
        inputSchema: s.obj(
          {
            to: { ...emails("Recipients"), minItems: 1 },
            cc: emails("Cc"),
            bcc: emails("Bcc"),
            from: { ...email, description: "Verified sender address" },
            fromName: s.str("Sender name"),
            replyTo: email,
            subject: s.str("Subject", { maxLength: 998 }),
            text: s.str("Plain-text body"),
            html: s.str("HTML body"),
            templateId: s.str("Dynamic template id (d-…)"),
            dynamicTemplateData: s.map("Template data"),
            categories: s.arr(s.str(), "Categories", { maxItems: 10 }),
          },
          ["to", "from", "subject"],
        ),
      },
      async (ctx, i) => {
        if (!i.text && !i.html && !i.templateId) throw new ConnectorError("invalid_input", "Provide text, html or templateId");
        const content = [
          ...(i.text ? [{ type: "text/plain", value: i.text }] : []),
          ...(i.html ? [{ type: "text/html", value: i.html }] : []),
        ];
        const list = (l?: string[]) => (l?.length ? l.map((e) => ({ email: e })) : undefined);
        const r = await ctx.http.request({
          method: "POST",
          url: "https://api.sendgrid.com/v3/mail/send",
          headers: { authorization: `Bearer ${credField(ctx, "apiKey")}` },
          json: compact({
            personalizations: [compact({ to: list(i.to), cc: list(i.cc), bcc: list(i.bcc), dynamic_template_data: i.dynamicTemplateData })],
            from: compact({ email: i.from, name: i.fromName }),
            reply_to: i.replyTo ? { email: i.replyTo } : undefined,
            subject: i.subject,
            content: content.length ? content : undefined,
            template_id: i.templateId,
            categories: i.categories,
          }),
          serviceName: "SendGrid API",
          responseType: "text",
        });
        return { accepted: r.status === 202, messageId: r.headers["x-message-id"] ?? null };
      },
    ),
  },
});
