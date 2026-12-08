import nodemailer from "nodemailer";
import { action, credField, credOptional, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { oneLine } from "./lib/util.js";

const email = s.str(undefined, { minLength: 3, maxLength: 320 });

async function transport(ctx: ActionContext) {
  const host = credField(ctx, "host");
  const port = Number(credOptional(ctx, "port") ?? "587");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConnectorError("invalid_input", "Invalid SMTP port");
  const secure = (credOptional(ctx, "secure") ?? (port === 465 ? "true" : "false")) === "true";
  const [addr] = await ctx.net.resolveSafe(host); // SSRF check + pin the validated address
  return nodemailer.createTransport({
    host: addr!.address,
    port,
    secure,
    requireTLS: !secure && credOptional(ctx, "requireTLS") !== "false",
    auth: credOptional(ctx, "username") ? { user: credField(ctx, "username"), pass: credField(ctx, "password") } : undefined,
    tls: { servername: host, rejectUnauthorized: true, minVersion: "TLSv1.2" },
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}

export default defineConnector({
  key: "smtp",
  name: "SMTP Email",
  category: "email",
  icon: "✉",
  description: "Send email through any SMTP server (TLS required by default).",
  auth: {
    type: "custom",
    fields: [
      { key: "host", label: "SMTP host", secret: false },
      { key: "port", label: "Port (587 default, 465 = implicit TLS)", secret: false, optional: true },
      { key: "secure", label: "Implicit TLS true/false", secret: false, optional: true },
      { key: "username", label: "Username", secret: false, optional: true },
      { key: "password", label: "Password", secret: true, optional: true },
      { key: "from", label: "Default From address", secret: false, optional: true },
    ],
  },
  actions: {
    send_email: action<{ to: string[]; cc?: string[]; bcc?: string[]; from?: string; replyTo?: string; subject: string; text?: string; html?: string }>(
      {
        name: "Send email",
        description: "Send an email via SMTP.",
        risk: "high",
        inputSchema: s.obj(
          {
            to: s.arr(email, "Recipients", { minItems: 1, maxItems: 100 }),
            cc: s.arr(email, "Cc", { maxItems: 100 }),
            bcc: s.arr(email, "Bcc", { maxItems: 100 }),
            from: email,
            replyTo: email,
            subject: s.str("Subject", { maxLength: 998 }),
            text: s.str("Plain-text body"),
            html: s.str("HTML body"),
          },
          ["to", "subject"],
        ),
      },
      async (ctx, i) => {
        const from = i.from ?? credOptional(ctx, "from") ?? credOptional(ctx, "username");
        if (!from) throw new ConnectorError("invalid_input", 'Provide "from" (or set a default From on the credential)');
        if (!i.text && !i.html) throw new ConnectorError("invalid_input", "Provide text or html");
        const t = await transport(ctx);
        try {
          const info = await t.sendMail({
            from: oneLine(from), to: i.to.map(oneLine), cc: i.cc?.map(oneLine), bcc: i.bcc?.map(oneLine), replyTo: i.replyTo ? oneLine(i.replyTo) : undefined,
            subject: oneLine(i.subject), text: i.text, html: i.html,
          });
          return { messageId: info.messageId, accepted: info.accepted, rejected: info.rejected, response: String(info.response ?? "").slice(0, 200) };
        } catch (e) {
          const err = e as { code?: string; responseCode?: number; message?: string };
          throw new ConnectorError(err.code === "ETIMEDOUT" ? "timeout" : "upstream_error", `SMTP error${err.responseCode ? ` ${err.responseCode}` : ""}${err.code ? ` (${err.code})` : ""}`);
        } finally {
          t.close();
        }
      },
    ),
    verify: action<Record<string, never>>(
      { name: "Verify connection", description: "Check that the SMTP server accepts the connection and credentials.", risk: "low", inputSchema: s.obj({}) },
      async (ctx) => {
        const t = await transport(ctx);
        try {
          await t.verify();
          return { ok: true };
        } catch (e) {
          const err = e as { code?: string; responseCode?: number };
          throw new ConnectorError("upstream_error", `SMTP verification failed${err.responseCode ? ` ${err.responseCode}` : ""}${err.code ? ` (${err.code})` : ""}`);
        } finally {
          t.close();
        }
      },
    ),
  },
});
