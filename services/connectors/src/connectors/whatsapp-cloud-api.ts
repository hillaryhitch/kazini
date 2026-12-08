import { action, bearerToken, credField, credOptional, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { seg } from "./lib/util.js";

function endpoint(ctx: ActionContext): string {
  const version = credOptional(ctx, "apiVersion") ?? "v21.0";
  if (!/^v\d{1,2}\.\d$/.test(version)) throw new ConnectorError("invalid_input", "apiVersion must look like v21.0");
  return `https://graph.facebook.com/${version}/${seg(credField(ctx, "phoneNumberId"), "phoneNumberId")}/messages`;
}

function recipient(to: string): string {
  const d = to.replace(/[\s()+-]/g, "");
  if (!/^\d{8,15}$/.test(d)) throw new ConnectorError("invalid_input", '"to" must be a phone number in international format, e.g. 254712345678');
  return d;
}

async function send(ctx: ActionContext, payload: Record<string, unknown>) {
  const r = await ctx.http.request<{ messages?: Array<{ id: string; message_status?: string }>; contacts?: Array<{ wa_id?: string }> }>({
    method: "POST",
    url: endpoint(ctx),
    headers: { authorization: `Bearer ${bearerToken(ctx)}` },
    json: { messaging_product: "whatsapp", recipient_type: "individual", ...payload },
    serviceName: "WhatsApp Cloud API",
    describeError: (d) => {
      const e = (d as { error?: { message?: string; error_data?: { details?: string } } })?.error;
      return e ? [e.message, e.error_data?.details].filter(Boolean).join(" — ") : undefined;
    },
  });
  return { messageId: r.data.messages?.[0]?.id ?? null, status: r.data.messages?.[0]?.message_status ?? "accepted", waId: r.data.contacts?.[0]?.wa_id ?? null };
}

export default defineConnector({
  key: "whatsapp-cloud-api",
  name: "WhatsApp Business (Cloud API)",
  category: "communication",
  icon: "whatsapp",
  description: "Send WhatsApp text and template messages through Meta's Cloud API.",
  auth: {
    type: "bearer",
    fields: [
      { key: "token", label: "System user access token", secret: true },
      { key: "phoneNumberId", label: "Phone number ID", secret: false },
      { key: "apiVersion", label: "Graph API version (default v21.0)", secret: false, optional: true },
    ],
  },
  actions: {
    send_text: action<{ to: string; body: string; previewUrl?: boolean }>(
      {
        name: "Send text message",
        description: "Send a free-form text (only within the 24h customer service window).",
        risk: "high",
        inputSchema: s.obj({ to: s.str("Recipient phone, e.g. 254712345678"), body: s.str("Text", { minLength: 1, maxLength: 4096 }), previewUrl: s.bool("Show link preview", { default: false }) }, ["to", "body"]),
      },
      (ctx, i) => send(ctx, { to: recipient(i.to), type: "text", text: { preview_url: i.previewUrl ?? false, body: i.body } }),
    ),
    send_template: action<{ to: string; templateName: string; languageCode?: string; bodyParameters?: string[]; components?: unknown[] }>(
      {
        name: "Send template message",
        description: "Send an approved template (works outside the 24h window).",
        risk: "high",
        inputSchema: s.obj(
          {
            to: s.str("Recipient phone, e.g. 254712345678"),
            templateName: s.str("Approved template name", { pattern: "^[a-z0-9_]{1,512}$" }),
            languageCode: s.str("Template language code", { default: "en_US" }),
            bodyParameters: s.arr(s.str(), "Values for {{1}}, {{2}}… in the body"),
            components: s.arr({ type: "object" }, "Raw template components (overrides bodyParameters)"),
          },
          ["to", "templateName"],
        ),
      },
      (ctx, i) => {
        const components = i.components ?? (i.bodyParameters?.length ? [{ type: "body", parameters: i.bodyParameters.map((text) => ({ type: "text", text })) }] : undefined);
        return send(ctx, { to: recipient(i.to), type: "template", template: { name: i.templateName, language: { code: i.languageCode ?? "en_US" }, ...(components ? { components } : {}) } });
      },
    ),
  },
});
