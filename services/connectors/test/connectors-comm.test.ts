import { beforeEach, describe, expect, it, vi } from "vitest";
import { bearer, capture, oauth, setup } from "./helpers.js";

const sent: Array<{ opts: any; mail: any }> = [];
vi.mock("nodemailer", () => ({
  default: {
    createTransport: (opts: any) => ({
      sendMail: async (mail: any) => {
        sent.push({ opts, mail });
        return { messageId: "<m1@test>", accepted: mail.to, rejected: [], response: "250 OK" };
      },
      verify: async () => true,
      close: () => undefined,
    }),
  },
}));

describe("slack", () => {
  it("posts a message", async () => {
    const { exec, mock } = await setup();
    const seen = capture(mock.get("https://slack.com"), { path: "/api/chat.postMessage", method: "POST" }, 200, { ok: true, channel: "C1", ts: "1.2", message: { text: "hi" } });
    const r = await exec({ connector: "slack", action: "post_message", input: { channel: "C1", text: "hi", threadTs: "1.0" }, credential: bearer("xoxb-123456") });
    expect(r).toMatchObject({ ok: true, output: { channel: "C1", ts: "1.2" }, risk: "high" });
    expect(seen[0]!.headers.authorization).toBe("Bearer xoxb-123456");
    expect(seen[0]!.json()).toEqual({ channel: "C1", text: "hi", thread_ts: "1.0" });
  });

  it("maps ok:false API errors", async () => {
    const { exec, mock } = await setup();
    capture(mock.get("https://slack.com"), { path: "/api/chat.postMessage", method: "POST" }, 200, { ok: false, error: "channel_not_found" });
    expect(await exec({ connector: "slack", action: "post_message", input: { channel: "C9", text: "x" }, credential: bearer("xoxb-123456") })).toMatchObject({ ok: false, code: "not_found", error: "Slack API error: channel_not_found" });
  });

  it("lists channels", async () => {
    const { exec, mock } = await setup();
    const seen = capture(mock.get("https://slack.com"), { path: (p) => p.startsWith("/api/conversations.list?") }, 200, { ok: true, channels: [{ id: "C1", name: "general", is_private: false, num_members: 3, topic: { value: "t" } }], response_metadata: { next_cursor: "" } });
    const r = await exec({ connector: "slack", action: "list_channels", input: {}, credential: bearer("xoxb-123456") });
    expect(r.output).toEqual({ channels: [{ id: "C1", name: "general", isPrivate: false, numMembers: 3, topic: "t" }], nextCursor: null });
    expect(seen[0]!.path).toContain("types=public_channel%2Cprivate_channel");
  });

  it("uploads a text file via the external upload flow", async () => {
    const { exec, mock } = await setup();
    const pool = mock.get("https://slack.com");
    const a = capture(pool, { path: "/api/files.getUploadURLExternal", method: "POST" }, 200, { ok: true, upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F123" });
    const b = capture(mock.get("https://files.slack.com"), { path: "/upload/v1/abc", method: "POST" }, 200, "OK - 5", { "content-type": "text/plain" });
    const c = capture(pool, { path: "/api/files.completeUploadExternal", method: "POST" }, 200, { ok: true, files: [{ id: "F123", title: "r.md", permalink: "https://x.slack.com/files/F123" }] });
    const r = await exec({ connector: "slack", action: "upload_text_file", input: { channel: "C1", filename: "r.md", content: "hello" }, credential: bearer("xoxb-123456") });
    expect(r).toMatchObject({ ok: true, output: { fileId: "F123", permalink: "https://x.slack.com/files/F123" } });
    expect(a[0]!.body).toBe("filename=r.md&length=5");
    expect(b[0]!.body).toBe("hello");
    expect(b[0]!.headers.authorization).toBeUndefined();
    expect(c[0]!.json()).toEqual({ files: [{ id: "F123", title: "r.md" }], channel_id: "C1" });
  });
});

describe("microsoft teams & outlook", () => {
  it("posts an adaptive card to an incoming webhook", async () => {
    const { exec, mock } = await setup();
    const seen = capture(mock.get("https://prod-01.westeurope.logic.azure.com"), { path: "/workflows/abc/triggers/manual/paths/invoke?sig=s", method: "POST" }, 202, "", {});
    const r = await exec({ connector: "microsoft-teams", action: "post_webhook_message", input: { text: "Deploy done", title: "CI" }, credential: { type: "custom", data: { webhookUrl: "https://prod-01.westeurope.logic.azure.com/workflows/abc/triggers/manual/paths/invoke?sig=s" } } });
    expect(r.ok).toBe(true);
    const card = seen[0]!.json().attachments[0];
    expect(card.contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(card.content.body.map((b: any) => b.text)).toEqual(["CI", "Deploy done"]);
  });

  it("sends a Graph channel message", async () => {
    const { exec, mock } = await setup();
    const seen = capture(mock.get("https://graph.microsoft.com"), { path: "/v1.0/teams/T1/channels/19%3Aabc%40thread.tacv2/messages", method: "POST" }, 201, { id: "m1", webUrl: "https://teams/x" });
    const r = await exec({ connector: "microsoft-teams", action: "send_channel_message", input: { teamId: "T1", channelId: "19:abc@thread.tacv2", content: "<b>hi</b>", contentType: "html" }, credential: oauth("graph-token-123") });
    expect(r).toMatchObject({ ok: true, output: { id: "m1" } });
    expect(seen[0]!.json()).toEqual({ body: { contentType: "html", content: "<b>hi</b>" } });
    expect(seen[0]!.headers.authorization).toBe("Bearer graph-token-123");
  });

  it("sends Outlook mail", async () => {
    const { exec, mock } = await setup();
    const seen = capture(mock.get("https://graph.microsoft.com"), { path: "/v1.0/me/sendMail", method: "POST" }, 202, "", {});
    const r = await exec({ connector: "outlook-mail", action: "send_mail", input: { to: ["a@b.co"], cc: ["c@d.co"], subject: "Hi", body: "Body" }, credential: oauth() });
    expect(r).toMatchObject({ ok: true, output: { sent: true } });
    expect(seen[0]!.json().message).toMatchObject({ subject: "Hi", toRecipients: [{ emailAddress: { address: "a@b.co" } }], ccRecipients: [{ emailAddress: { address: "c@d.co" } }] });
  });
});

describe("gmail", () => {
  it("sends a MIME message as base64url raw and is header-injection safe", async () => {
    const { exec, mock } = await setup();
    const seen = capture(mock.get("https://gmail.googleapis.com"), { path: "/gmail/v1/users/me/messages/send", method: "POST" }, 200, { id: "g1", threadId: "t1", labelIds: ["SENT"] });
    const r = await exec({ connector: "gmail", action: "send_email", input: { to: ["a@b.co"], subject: "Habari\r\nBcc: evil@x.co", text: "Karibu" }, credential: oauth() });
    expect(r).toMatchObject({ ok: true, output: { id: "g1", threadId: "t1" } });
    const raw = Buffer.from(seen[0]!.json().raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    expect(raw).toContain("To: a@b.co");
    expect(raw).toContain("Subject: Habari Bcc: evil@x.co");
    expect(raw).not.toMatch(/^Bcc:/m);
    expect(raw).toContain(Buffer.from("Karibu").toString("base64"));
  });

  it("gets a message with decoded body", async () => {
    const { exec, mock } = await setup();
    capture(mock.get("https://gmail.googleapis.com"), { path: "/gmail/v1/users/me/messages/abc?format=full" }, 200, {
      id: "abc", threadId: "t", internalDate: "1700000000000",
      payload: { mimeType: "multipart/alternative", headers: [{ name: "Subject", value: "S" }, { name: "From", value: "x@y.z" }], parts: [{ mimeType: "text/plain", body: { data: Buffer.from("hello world").toString("base64url") } }, { mimeType: "application/pdf", filename: "a.pdf", body: { attachmentId: "att1", size: 10 } }] },
    });
    const r = await exec({ connector: "gmail", action: "get_message", input: { id: "abc" }, credential: oauth() });
    expect(r.output).toMatchObject({ subject: "S", from: "x@y.z", body: "hello world", attachments: [{ filename: "a.pdf", attachmentId: "att1" }] });
  });
});

describe("messaging", () => {
  it("whatsapp text and template", async () => {
    const { exec, mock } = await setup();
    const pool = mock.get("https://graph.facebook.com");
    const t = capture(pool, { path: "/v21.0/1234567890/messages", method: "POST" }, 200, { messages: [{ id: "wamid.1" }], contacts: [{ wa_id: "254712345678" }] });
    const cred = { type: "bearer", data: { token: "EAAG-token", phoneNumberId: "1234567890" } };
    expect(await exec({ connector: "whatsapp-cloud-api", action: "send_text", input: { to: "+254 712 345 678", body: "Hi" }, credential: cred })).toMatchObject({ ok: true, output: { messageId: "wamid.1" } });
    expect(t[0]!.json()).toEqual({ messaging_product: "whatsapp", recipient_type: "individual", to: "254712345678", type: "text", text: { preview_url: false, body: "Hi" } });
    const tp = capture(pool, { path: "/v21.0/1234567890/messages", method: "POST" }, 200, { messages: [{ id: "wamid.2" }] });
    await exec({ connector: "whatsapp-cloud-api", action: "send_template", input: { to: "254712345678", templateName: "order_update", languageCode: "en", bodyParameters: ["Jane", "42"] }, credential: cred });
    expect(tp[0]!.json().template).toEqual({ name: "order_update", language: { code: "en" }, components: [{ type: "body", parameters: [{ type: "text", text: "Jane" }, { type: "text", text: "42" }] }] });
    capture(pool, { path: "/v21.0/1234567890/messages", method: "POST" }, 400, { error: { message: "(#131030) Recipient not in allowed list" } });
    expect(await exec({ connector: "whatsapp-cloud-api", action: "send_text", input: { to: "254712345678", body: "Hi" }, credential: cred })).toMatchObject({ ok: false, error: expect.stringContaining("Recipient not in allowed list") });
  });

  it("twilio sms", async () => {
    const { exec, mock } = await setup();
    const sid = `AC${"a".repeat(32)}`;
    const seen = capture(mock.get("https://api.twilio.com"), { path: `/2010-04-01/Accounts/${sid}/Messages.json`, method: "POST" }, 201, { sid: `SM${"b".repeat(32)}`, status: "queued", to: "+254712345678" });
    const r = await exec({ connector: "twilio-sms", action: "send_sms", input: { to: "+254712345678", from: "+15005550006", body: "Hello" }, credential: { type: "basic", data: { username: sid, password: "authtoken123" } } });
    expect(r).toMatchObject({ ok: true, output: { status: "queued" } });
    expect(new URLSearchParams(seen[0]!.body).get("To")).toBe("+254712345678");
    expect(seen[0]!.headers.authorization).toBe(`Basic ${Buffer.from(`${sid}:authtoken123`).toString("base64")}`);
    expect(await exec({ connector: "twilio-sms", action: "send_sms", input: { to: "0712", from: "+1", body: "x" }, credential: { type: "basic", data: { username: sid, password: "authtoken123" } } })).toMatchObject({ ok: false, code: "invalid_input" });
  });

  it("africa's talking sms (sandbox by username)", async () => {
    const { exec, mock } = await setup();
    const seen = capture(mock.get("https://api.sandbox.africastalking.com"), { path: "/version1/messaging", method: "POST" }, 201, { SMSMessageData: { Message: "Sent to 1/1", Recipients: [{ number: "+254712345678", status: "Success", statusCode: 101, cost: "KES 0.8", messageId: "ATX1" }] } });
    const r = await exec({ connector: "africas-talking-sms", action: "send_sms", input: { to: ["+254712345678"], message: "Habari", from: "KAZINI" }, credential: { type: "api_key", data: { username: "sandbox", apiKey: "atsk_123456" } } });
    expect(r).toMatchObject({ ok: true, output: { sent: 1, failed: 0 } });
    const form = new URLSearchParams(seen[0]!.body);
    expect(form.get("username")).toBe("sandbox");
    expect(form.get("to")).toBe("+254712345678");
    expect(seen[0]!.headers.apikey).toBe("atsk_123456");
  });
});

describe("email", () => {
  beforeEach(() => {
    sent.length = 0;
  });

  it("sendgrid", async () => {
    const { exec, mock } = await setup();
    const seen = capture(mock.get("https://api.sendgrid.com"), { path: "/v3/mail/send", method: "POST" }, 202, "", { "x-message-id": "sg-1" });
    const r = await exec({ connector: "sendgrid", action: "send_email", input: { to: ["a@b.co"], from: "noreply@kazini.co.ke", subject: "S", text: "T", html: "<p>T</p>" }, credential: { type: "api_key", data: { apiKey: "SG.key-12345" } } });
    expect(r).toMatchObject({ ok: true, output: { accepted: true, messageId: "sg-1" } });
    expect(seen[0]!.json()).toMatchObject({ personalizations: [{ to: [{ email: "a@b.co" }] }], from: { email: "noreply@kazini.co.ke" }, content: [{ type: "text/plain", value: "T" }, { type: "text/html", value: "<p>T</p>" }] });
    expect(seen[0]!.headers.authorization).toBe("Bearer SG.key-12345");
  });

  it("smtp pins the validated address, keeps TLS servername, refuses private hosts", async () => {
    const { exec } = await setup();
    const cred = { type: "custom", data: { host: "smtp.example.com", port: "587", username: "u@example.com", password: "pw-123456" } };
    const r = await exec({ connector: "smtp", action: "send_email", input: { to: ["a@b.co"], subject: "Hi\nthere", text: "x" }, credential: cred });
    expect(r).toMatchObject({ ok: true, output: { messageId: "<m1@test>" } });
    expect(sent[0]!.opts).toMatchObject({ host: "93.184.216.34", port: 587, tls: { servername: "smtp.example.com", rejectUnauthorized: true }, requireTLS: true });
    expect(sent[0]!.mail.subject).toBe("Hi there");
    const blocked = await exec({ connector: "smtp", action: "send_email", input: { to: ["a@b.co"], from: "me@x.co", subject: "x", text: "x" }, credential: { type: "custom", data: { host: "internal.corp" } } });
    expect(blocked).toMatchObject({ ok: false, code: "blocked" });
  });
});
