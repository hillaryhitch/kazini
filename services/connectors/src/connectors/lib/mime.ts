/** Minimal RFC 5322 / MIME message builder (for Gmail raw send). Header injection safe. */
import { randomBytes } from "node:crypto";
import { oneLine } from "./util.js";

function encodeHeader(v: string): string {
  const s = oneLine(v);
  // RFC 2047 encoded-word for non-ASCII
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;
}

function addressList(list: string[]): string {
  return list.map((a) => oneLine(a)).join(", ");
}

export interface MimeMessage {
  from?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string;
  subject: string;
  text?: string;
  html?: string;
  inReplyTo?: string;
  references?: string;
}

function b64Lines(s: string): string {
  return Buffer.from(s, "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

export function buildMime(m: MimeMessage): string {
  const h: string[] = [];
  if (m.from) h.push(`From: ${encodeHeader(m.from)}`);
  h.push(`To: ${addressList(m.to)}`);
  if (m.cc?.length) h.push(`Cc: ${addressList(m.cc)}`);
  if (m.bcc?.length) h.push(`Bcc: ${addressList(m.bcc)}`);
  if (m.replyTo) h.push(`Reply-To: ${oneLine(m.replyTo)}`);
  if (m.inReplyTo) h.push(`In-Reply-To: ${oneLine(m.inReplyTo)}`);
  if (m.references) h.push(`References: ${oneLine(m.references)}`);
  h.push(`Subject: ${encodeHeader(m.subject)}`);
  h.push("MIME-Version: 1.0");
  const text = m.text ?? "";
  if (m.html) {
    const boundary = `kz_${randomBytes(12).toString("hex")}`;
    h.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    return [
      ...h,
      "",
      `--${boundary}`,
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      b64Lines(text),
      `--${boundary}`,
      "Content-Type: text/html; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      b64Lines(m.html),
      `--${boundary}--`,
      "",
    ].join("\r\n");
  }
  h.push("Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64");
  return [...h, "", b64Lines(text), ""].join("\r\n");
}
