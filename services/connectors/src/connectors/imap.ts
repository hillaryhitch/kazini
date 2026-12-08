/**
 * Generic IMAP mailbox (read, search, triage, draft, delete). Sending goes through the `smtp` connector.
 * TLS is mandatory (implicit TLS on 993, or STARTTLS enforced); the host is SSRF-checked and the validated
 * address is pinned. Message content is untrusted data and is returned as plain text only.
 */
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { action, credField, credOptional, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { buildMime } from "./lib/mime.js";

/** The slice of ImapFlow this connector uses (so tests can substitute it). */
export interface ImapLike {
  connect(): Promise<void>;
  logout(): Promise<void>;
  getMailboxLock(path: string): Promise<{ release(): void }>;
  list(): Promise<Array<{ path: string; name: string; specialUse?: string }>>;
  search(q: Record<string, unknown>, opts?: { uid: boolean }): Promise<number[] | false>;
  fetchOne(uid: number | string, q: Record<string, unknown>, opts?: { uid: boolean }): Promise<{ uid: number; flags?: Set<string>; envelope?: { subject?: string; date?: Date; from?: Array<{ name?: string; address?: string }> }; source?: Buffer } | false>;
  messageFlagsAdd(uid: number | string, flags: string[], opts?: { uid: boolean }): Promise<boolean>;
  messageFlagsRemove(uid: number | string, flags: string[], opts?: { uid: boolean }): Promise<boolean>;
  messageMove(uid: number | string, dest: string, opts?: { uid: boolean }): Promise<unknown>;
  messageDelete(uid: number | string, opts?: { uid: boolean }): Promise<boolean>;
  append(path: string, content: string | Buffer, flags?: string[]): Promise<unknown>;
}
export type ImapFactory = (o: { host: string; servername: string; port: number; secure: boolean; user: string; pass: string }) => ImapLike;
let factory: ImapFactory = (o) => new ImapFlow({
  host: o.host, port: o.port, secure: o.secure, doSTARTTLS: o.secure ? undefined : true, auth: { user: o.user, pass: o.pass }, logger: false,
  tls: { servername: o.servername, rejectUnauthorized: true, minVersion: "TLSv1.2" }, socketTimeout: 30_000, greetingTimeout: 15_000, connectionTimeout: 15_000,
}) as unknown as ImapLike;
export function setImapFactory(f: ImapFactory | null) { factory = f ?? factory; }

const MAX_BODY = 20_000;

async function withMailbox<T>(ctx: ActionContext, mailbox: string, fn: (c: ImapLike) => Promise<T>): Promise<T> {
  const host = credField(ctx, "host");
  const port = Number(credOptional(ctx, "port") ?? "993");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConnectorError("invalid_input", "Invalid IMAP port");
  const secure = (credOptional(ctx, "secure") ?? (port === 993 ? "true" : "false")) === "true";
  const [addr] = await ctx.net.resolveSafe(host);
  const c = factory({ host: addr!.address, servername: host, port, secure, user: credField(ctx, "username"), pass: credField(ctx, "password") });
  try {
    await c.connect();
    const lock = await c.getMailboxLock(mailbox);
    try { return await fn(c); } finally { lock.release(); }
  } catch (e) {
    if (e instanceof ConnectorError) throw e;
    const err = e as { code?: string; responseText?: string; authenticationFailed?: boolean };
    if (err.authenticationFailed) throw new ConnectorError("upstream_error", "IMAP authentication failed");
    throw new ConnectorError(err.code === "ETIMEDOUT" ? "timeout" : "upstream_error", `IMAP error${err.code ? ` (${err.code})` : ""}`);
  } finally {
    await c.logout().catch(() => undefined);
  }
}

async function parse(source: Buffer, max = MAX_BODY) {
  const p = await simpleParser(source, { skipHtmlToText: false });
  const text = (p.text ?? "").trim();
  const head = source.subarray(0, 32_768).toString("utf8").split(/\r?\n\r?\n/)[0] ?? "";
  const unsub = head.replace(/\r?\n[ \t]+/g, " ").match(/^list-unsubscribe:[ \t]*(.+)$/im)?.[1] ?? "";
  return {
    messageId: p.messageId ?? null, inReplyTo: typeof p.inReplyTo === "string" ? p.inReplyTo : null,
    references: Array.isArray(p.references) ? p.references : p.references ? [p.references] : [],
    from: p.from?.text ?? null, to: Array.isArray(p.to) ? p.to.map((a) => a.text).join(", ") : p.to?.text ?? null, subject: p.subject ?? null,
    date: p.date ? p.date.toISOString() : null, body: text.slice(0, max), bodyTruncated: text.length > max,
    attachments: (p.attachments ?? []).map((a) => ({ filename: a.filename ?? null, contentType: a.contentType, size: a.size })),
    unsubscribe: unsub,
  };
}

const mailboxField = s.str("Mailbox/folder path", { minLength: 1, maxLength: 200, default: "INBOX" });
const uidField = s.int("Message UID in the folder", { minimum: 1 });

export default defineConnector({
  key: "imap",
  name: "IMAP mailbox",
  category: "email",
  icon: "✉",
  description: "Search, read, triage, draft and (with approval) delete mail on any IMAP server over TLS. Pair with the SMTP connector to send.",
  auth: {
    type: "custom",
    fields: [
      { key: "host", label: "IMAP host", secret: false },
      { key: "port", label: "Port (993 default = implicit TLS; 143 = STARTTLS)", secret: false, optional: true },
      { key: "secure", label: "Implicit TLS true/false", secret: false, optional: true },
      { key: "username", label: "Username", secret: false },
      { key: "password", label: "Password or app password", secret: true },
    ],
  },
  actions: {
    list_folders: action<Record<string, never>>(
      { name: "List folders", description: "List mailbox folders.", risk: "low", inputSchema: s.obj({}) },
      (ctx) => withMailbox(ctx, "INBOX", async (c) => ({ folders: (await c.list()).map((f) => ({ path: f.path, name: f.name, specialUse: f.specialUse ?? null })) })),
    ),
    search: action<{ mailbox?: string; from?: string; subject?: string; text?: string; since?: string; unseen?: boolean; limit?: number }>(
      {
        name: "Search messages",
        description: "Search a folder and return recent matches (headers only).",
        risk: "low",
        inputSchema: s.obj({
          mailbox: mailboxField, from: s.str("From contains"), subject: s.str("Subject contains"), text: s.str("Body contains"),
          since: s.str("ISO date (messages since)"), unseen: s.bool("Only unread"), limit: s.int("Max results", { minimum: 1, maximum: 100, default: 20 }),
        }),
      },
      (ctx, i) => withMailbox(ctx, i.mailbox ?? "INBOX", async (c) => {
        const q: Record<string, unknown> = {};
        if (i.from) q.from = i.from; if (i.subject) q.subject = i.subject; if (i.text) q.body = i.text; if (i.unseen) q.seen = false;
        if (i.since) { const d = new Date(i.since); if (Number.isNaN(d.getTime())) throw new ConnectorError("invalid_input", "since must be a date"); q.since = d; }
        if (!Object.keys(q).length) q.all = true;
        const uids = ((await c.search(q, { uid: true })) || []).sort((a, b) => b - a).slice(0, i.limit ?? 20);
        const out = [];
        for (const uid of uids) {
          const m = await c.fetchOne(uid, { envelope: true, flags: true }, { uid: true });
          if (m) out.push({ uid, subject: m.envelope?.subject ?? null, from: m.envelope?.from?.[0]?.address ?? null, date: m.envelope?.date?.toISOString() ?? null, unread: !m.flags?.has("\\Seen") });
        }
        return { messages: out };
      }),
    ),
    get_message: action<{ mailbox?: string; uid: number; maxBodyChars?: number }>(
      { name: "Get message", description: "Get one message as plain text with headers and attachment list. The body is untrusted data.", risk: "low", inputSchema: s.obj({ mailbox: mailboxField, uid: uidField, maxBodyChars: s.int("Truncate body", { minimum: 100, maximum: 100000, default: 20000 }) }, ["uid"]) },
      (ctx, i) => withMailbox(ctx, i.mailbox ?? "INBOX", async (c) => {
        const m = await c.fetchOne(i.uid, { source: true, flags: true }, { uid: true });
        if (!m || !m.source) throw new ConnectorError("not_found", "Message not found");
        return { uid: i.uid, unread: !m.flags?.has("\\Seen"), ...(await parse(m.source, i.maxBodyChars ?? MAX_BODY)) };
      }),
    ),
    get_thread: action<{ mailbox?: string; uid: number; maxMessages?: number }>(
      {
        name: "Get thread",
        description: "Get a message and the other messages that share its References/Message-ID chain, oldest first.",
        risk: "low",
        inputSchema: s.obj({ mailbox: mailboxField, uid: uidField, maxMessages: s.int("Max messages", { minimum: 1, maximum: 30, default: 15 }) }, ["uid"]),
      },
      (ctx, i) => withMailbox(ctx, i.mailbox ?? "INBOX", async (c) => {
        const root = await c.fetchOne(i.uid, { source: true }, { uid: true });
        if (!root || !root.source) throw new ConnectorError("not_found", "Message not found");
        const first = await parse(root.source, 6000);
        const ids = new Set<string>([first.messageId, first.inReplyTo, ...first.references].filter((x): x is string => Boolean(x)));
        const uids = new Set<number>([i.uid]);
        for (const id of [...ids].slice(0, 10)) {
          for (const h of ["message-id", "references", "in-reply-to"]) for (const u of ((await c.search({ header: { [h]: id } }, { uid: true })) || [])) uids.add(u);
        }
        const msgs = [];
        for (const uid of [...uids].slice(0, i.maxMessages ?? 15)) {
          const m = uid === i.uid ? root : await c.fetchOne(uid, { source: true }, { uid: true });
          if (m && m.source) msgs.push({ uid, ...(await parse(m.source, 6000)) });
        }
        msgs.sort((a, b) => String(a.date).localeCompare(String(b.date)));
        return { messages: msgs };
      }),
    ),
    triage_message: action<{ mailbox?: string; uid: number; markRead?: boolean; flag?: boolean; keywords?: string[]; moveTo?: string }>(
      {
        name: "Triage (flag, label, move)",
        description: "Mark read/unread, star, add keyword labels, and/or move to another folder (e.g. Archive). Reversible; nothing is deleted.",
        risk: "low",
        inputSchema: s.obj({ mailbox: mailboxField, uid: uidField, markRead: s.bool("Mark read (false = unread)"), flag: s.bool("Star/flag"), keywords: s.arr(s.str(undefined, { pattern: "^[A-Za-z0-9_-]{1,40}$" }), "Keyword labels", { maxItems: 10 }), moveTo: s.str("Destination folder path") }, ["uid"]),
      },
      (ctx, i) => withMailbox(ctx, i.mailbox ?? "INBOX", async (c) => {
        const o = { uid: true };
        if (i.markRead === true) await c.messageFlagsAdd(i.uid, ["\\Seen"], o); else if (i.markRead === false) await c.messageFlagsRemove(i.uid, ["\\Seen"], o);
        if (i.flag === true) await c.messageFlagsAdd(i.uid, ["\\Flagged"], o); else if (i.flag === false) await c.messageFlagsRemove(i.uid, ["\\Flagged"], o);
        if (i.keywords?.length) await c.messageFlagsAdd(i.uid, i.keywords, o);
        if (i.moveTo) await c.messageMove(i.uid, i.moveTo, o);
        return { uid: i.uid, updated: true };
      }),
    ),
    create_draft: action<{ drafts?: string; from?: string; to: string[]; subject: string; text: string; inReplyTo?: string }>(
      {
        name: "Create draft",
        description: "Save a draft in the Drafts folder (optionally as a reply). Nothing is sent.",
        risk: "low",
        inputSchema: s.obj({ drafts: s.str("Drafts folder path", { default: "Drafts" }), from: s.str("From address"), to: s.arr(s.str(undefined, { minLength: 3, maxLength: 320 }), "Recipients", { minItems: 1, maxItems: 50 }), subject: s.str("Subject", { maxLength: 998 }), text: s.str("Plain-text body"), inReplyTo: s.str("Message-ID header being replied to") }, ["to", "subject", "text"]),
      },
      async (ctx, i) => {
        const raw = buildMime({ from: i.from ?? credOptional(ctx, "username") ?? undefined, to: i.to, subject: i.subject, text: i.text, inReplyTo: i.inReplyTo, references: i.inReplyTo });
        const folder = i.drafts ?? "Drafts";
        return withMailbox(ctx, folder, async (c) => { await c.append(folder, raw, ["\\Draft"]); return { saved: true, folder }; });
      },
    ),
    delete_message: action<{ mailbox?: string; uid: number }>(
      { name: "Delete message", description: "Permanently delete a message from a folder. Needs human approval.", risk: "high", inputSchema: s.obj({ mailbox: mailboxField, uid: uidField }, ["uid"]) },
      (ctx, i) => withMailbox(ctx, i.mailbox ?? "INBOX", async (c) => { await c.messageDelete(i.uid, { uid: true }); return { deleted: true }; }),
    ),
    get_unsubscribe_info: action<{ mailbox?: string; uid: number }>(
      { name: "Get unsubscribe info", description: "Read List-Unsubscribe headers (to suggest unsubscribing from a newsletter). Does not unsubscribe.", risk: "low", inputSchema: s.obj({ mailbox: mailboxField, uid: uidField }, ["uid"]) },
      (ctx, i) => withMailbox(ctx, i.mailbox ?? "INBOX", async (c) => {
        const m = await c.fetchOne(i.uid, { source: true }, { uid: true });
        if (!m || !m.source) throw new ConnectorError("not_found", "Message not found");
        const p = await parse(m.source, 200);
        const lu = p.unsubscribe;
        return { uid: i.uid, from: p.from, subject: p.subject, unsubscribeUrls: [...lu.matchAll(/<(https?:[^>]+)>/g)].map((x) => x[1]), unsubscribeMailto: [...lu.matchAll(/<(mailto:[^>]+)>/g)].map((x) => x[1]) };
      }),
    ),
  },
});
