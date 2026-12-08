import { action, bearerToken, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { compact } from "./lib/util.js";

const API = "https://slack.com/api";

interface SlackResponse {
  ok: boolean;
  error?: string;
  [k: string]: unknown;
}

async function slack(ctx: ActionContext, method: string, o: { json?: unknown; form?: Record<string, string | number | boolean | undefined>; query?: Record<string, string | number | boolean | undefined>; get?: boolean }) {
  const res = await ctx.http.request<SlackResponse>({
    method: o.get ? "GET" : "POST",
    url: `${API}/${method}`,
    headers: { authorization: `Bearer ${bearerToken(ctx)}`, ...(o.json ? { "content-type": "application/json; charset=utf-8" } : {}) },
    json: o.json,
    form: o.form,
    query: o.query,
    serviceName: "Slack API",
    responseType: "json",
  });
  if (!res.data?.ok) {
    const err = res.data?.error ?? "unknown_error";
    throw new ConnectorError(err === "ratelimited" ? "rate_limited" : err === "channel_not_found" ? "not_found" : "upstream_error", `Slack API error: ${err}`);
  }
  return res.data;
}

export default defineConnector({
  key: "slack",
  name: "Slack",
  category: "communication",
  icon: "💬",
  description: "Post messages, list channels and share files in Slack (bot token xoxb-…).",
  auth: { type: "bearer", fields: [{ key: "token", label: "Bot token (xoxb-…)", secret: true }] },
  actions: {
    post_message: action<{ channel: string; text: string; blocks?: unknown[]; threadTs?: string; unfurlLinks?: boolean }>(
      {
        name: "Post message",
        description: "Post a message to a channel, DM or thread.",
        risk: "high",
        inputSchema: s.obj(
          {
            channel: s.str("Channel ID (C…) or name", { minLength: 1 }),
            text: s.str("Message text (mrkdwn). Also used as the notification fallback for blocks.", { minLength: 1, maxLength: 40000 }),
            blocks: s.arr({ type: "object" }, "Block Kit blocks", { maxItems: 50 }),
            threadTs: s.str("Reply in thread with this parent ts"),
            unfurlLinks: s.bool("Unfurl links"),
          },
          ["channel", "text"],
        ),
      },
      async (ctx, i) => {
        const r = await slack(ctx, "chat.postMessage", {
          json: compact({ channel: i.channel, text: i.text, blocks: i.blocks, thread_ts: i.threadTs, unfurl_links: i.unfurlLinks }),
        });
        return { channel: r.channel, ts: r.ts, message: r.message };
      },
    ),
    list_channels: action<{ limit?: number; cursor?: string; types?: string; excludeArchived?: boolean }>(
      {
        name: "List channels",
        description: "List conversations the bot can see.",
        risk: "low",
        inputSchema: s.obj({
          limit: s.int("Page size", { minimum: 1, maximum: 1000, default: 200 }),
          cursor: s.str("Pagination cursor"),
          types: s.str("Comma-separated types", { default: "public_channel,private_channel" }),
          excludeArchived: s.bool("Exclude archived", { default: true }),
        }),
      },
      async (ctx, i) => {
        const r = await slack(ctx, "conversations.list", {
          get: true,
          query: compact({ limit: i.limit, cursor: i.cursor, types: i.types, exclude_archived: i.excludeArchived }),
        });
        const channels = (r.channels as Array<Record<string, unknown>> | undefined) ?? [];
        return {
          channels: channels.map((c) => ({
            id: c.id, name: c.name, isPrivate: c.is_private, isArchived: c.is_archived, isMember: c.is_member,
            numMembers: c.num_members, topic: (c.topic as { value?: string } | undefined)?.value,
          })),
          nextCursor: (r.response_metadata as { next_cursor?: string } | undefined)?.next_cursor || null,
        };
      },
    ),
    upload_text_file: action<{ channel: string; filename: string; content: string; title?: string; initialComment?: string; threadTs?: string }>(
      {
        name: "Upload text file",
        description: "Upload text content as a file and share it in a channel (uses the external upload flow).",
        risk: "high",
        inputSchema: s.obj(
          {
            channel: s.str("Channel ID (C…)", { minLength: 1 }),
            filename: s.str("File name, e.g. report.md", { minLength: 1, maxLength: 255 }),
            content: s.str("File content", { maxLength: 1_000_000 }),
            title: s.str("Title"),
            initialComment: s.str("Message posted with the file"),
            threadTs: s.str("Thread parent ts"),
          },
          ["channel", "filename", "content"],
        ),
      },
      async (ctx, i) => {
        const bytes = Buffer.from(i.content, "utf8");
        const up = await slack(ctx, "files.getUploadURLExternal", { form: { filename: i.filename, length: bytes.length } });
        const uploadUrl = String(up.upload_url ?? "");
        if (!uploadUrl.startsWith("https://")) throw new ConnectorError("upstream_error", "Slack returned an invalid upload URL");
        await ctx.http.request({
          method: "POST",
          url: uploadUrl,
          body: bytes,
          headers: { "content-type": "application/octet-stream" },
          serviceName: "Slack upload",
          responseType: "text",
        });
        const done = await slack(ctx, "files.completeUploadExternal", {
          json: compact({
            files: [{ id: up.file_id, title: i.title ?? i.filename }],
            channel_id: i.channel,
            initial_comment: i.initialComment,
            thread_ts: i.threadTs,
          }),
        });
        const f = ((done.files as Array<Record<string, unknown>> | undefined) ?? [])[0] ?? {};
        return { fileId: up.file_id, title: f.title ?? i.title ?? i.filename, permalink: f.permalink ?? null };
      },
    ),
  },
});
