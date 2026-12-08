import { action, credOptional, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { seg } from "./lib/util.js";

const GRAPH = "https://graph.microsoft.com/v1.0";

function graphToken(ctx: ActionContext): string {
  const t = credOptional(ctx, "accessToken", "token");
  if (!t) throw new ConnectorError("credential_missing", 'This action needs a Microsoft Graph access token (credential field "accessToken")');
  return t;
}

export default defineConnector({
  key: "microsoft-teams",
  name: "Microsoft Teams",
  category: "communication",
  icon: "👥",
  description: "Post to Teams channels via an incoming webhook (Workflows) or Microsoft Graph.",
  auth: {
    type: "custom",
    accepts: ["oauth2", "bearer"],
    fields: [
      { key: "webhookUrl", label: "Incoming webhook URL (for webhook posts)", secret: true, optional: true },
      { key: "accessToken", label: "Graph access token (ChannelMessage.Send)", secret: true, optional: true },
    ],
  },
  actions: {
    post_webhook_message: action<{ text: string; title?: string }>(
      {
        name: "Post via incoming webhook",
        description: "Post an Adaptive Card message to the channel bound to the webhook URL.",
        risk: "high",
        inputSchema: s.obj({ text: s.str("Message text (markdown subset)", { minLength: 1, maxLength: 28000 }), title: s.str("Optional bold title") }, ["text"]),
      },
      async (ctx, i) => {
        const url = credOptional(ctx, "webhookUrl");
        if (!url) throw new ConnectorError("credential_missing", 'Credential field "webhookUrl" is required for webhook posts');
        if (!url.startsWith("https://")) throw new ConnectorError("invalid_input", "Webhook URL must use https");
        const body: unknown[] = [];
        if (i.title) body.push({ type: "TextBlock", text: i.title, weight: "Bolder", size: "Medium", wrap: true });
        body.push({ type: "TextBlock", text: i.text, wrap: true });
        const res = await ctx.http.request({
          method: "POST",
          url,
          json: {
            type: "message",
            attachments: [
              {
                contentType: "application/vnd.microsoft.card.adaptive",
                content: { $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4", body },
              },
            ],
          },
          serviceName: "Teams webhook",
          responseType: "text",
        });
        return { delivered: true, status: res.status };
      },
    ),
    send_channel_message: action<{ teamId: string; channelId: string; content: string; contentType?: "text" | "html"; subject?: string }>(
      {
        name: "Send channel message (Graph)",
        description: "Send a message to a team channel with Microsoft Graph.",
        risk: "high",
        inputSchema: s.obj(
          {
            teamId: s.str("Team (group) ID", { minLength: 1 }),
            channelId: s.str("Channel ID", { minLength: 1 }),
            content: s.str("Message body", { minLength: 1 }),
            contentType: s.str("Body type", { enum: ["text", "html"], default: "text" }),
            subject: s.str("Subject"),
          },
          ["teamId", "channelId", "content"],
        ),
      },
      async (ctx, i) => {
        const res = await ctx.http.request<Record<string, unknown>>({
          method: "POST",
          url: `${GRAPH}/teams/${seg(i.teamId, "teamId")}/channels/${seg(i.channelId, "channelId")}/messages`,
          headers: { authorization: `Bearer ${graphToken(ctx)}` },
          json: { ...(i.subject ? { subject: i.subject } : {}), body: { contentType: i.contentType ?? "text", content: i.content } },
          serviceName: "Microsoft Graph",
        });
        return { id: res.data.id, webUrl: res.data.webUrl ?? null, createdDateTime: res.data.createdDateTime };
      },
    ),
    list_channels: action<{ teamId: string }>(
      {
        name: "List channels (Graph)",
        description: "List channels of a team.",
        risk: "low",
        inputSchema: s.obj({ teamId: s.str("Team (group) ID", { minLength: 1 }) }, ["teamId"]),
      },
      async (ctx, i) => {
        const res = await ctx.http.request<{ value?: Array<Record<string, unknown>> }>({
          url: `${GRAPH}/teams/${seg(i.teamId, "teamId")}/channels`,
          headers: { authorization: `Bearer ${graphToken(ctx)}` },
          serviceName: "Microsoft Graph",
        });
        return { channels: (res.data.value ?? []).map((c) => ({ id: c.id, displayName: c.displayName, description: c.description, membershipType: c.membershipType })) };
      },
    ),
  },
});
