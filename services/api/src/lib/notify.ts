/**
 * Alerts for Desktop Link: in-app, e-mail (SMTP) and web push (VAPID), plus the optional webhook.
 * Each person chooses, per event, which channels they want (notification_prefs); the defaults below apply until they choose.
 * E-mail and push are rate limited per user per hour so a runaway agent cannot flood anyone; the in-app list is not limited.
 * Alerts never carry file contents, only a short title, a sentence, and a link back to the app.
 */
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import nodemailer, { type Transporter } from "nodemailer";
import * as webpushNs from "web-push";
const webpush: typeof webpushNs = (webpushNs as unknown as { default?: typeof webpushNs }).default ?? webpushNs;
import type { Tx } from "../db/client.js";
import { NOTIFY_EVENTS, notificationPrefs, notifications, pushSubscriptions, users, type NotifyEvent } from "../db/schema.js";
import type { AppConfig } from "../config.js";

export type Channels = { inApp: boolean; email: boolean; push: boolean };
/** Until a person chooses: everything that needs them or tells them work is done goes to every channel that is configured. */
export const DEFAULT_CHANNELS: Record<NotifyEvent, Channels> = {
  prompt: { inApp: true, email: true, push: true },
  proposal: { inApp: true, email: true, push: true },
  run_finished: { inApp: true, email: true, push: true },
  run_failed: { inApp: true, email: true, push: true },
  run_needs_input: { inApp: true, email: true, push: true },
  reconnect: { inApp: true, email: false, push: false },
  device: { inApp: true, email: false, push: false },
};
export const EVENT_LABEL: Record<NotifyEvent, string> = {
  prompt: "The agent asks permission on your computer", proposal: "A change is ready for you to approve", run_finished: "A run finished",
  run_failed: "A run failed", run_needs_input: "A run needs your input", reconnect: "Your computer reconnected", device: "A computer was paired or changed",
};

export interface NotifyInput { orgId: string; userId: string; event: NotifyEvent; title: string; body?: string; link?: string | null; /** Send on every configured channel regardless of preferences (the test button). */ force?: boolean }
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const abs = (cfg: AppConfig, link: string | null | undefined) => (link ? `${cfg.WEB_ORIGIN.replace(/\/+$/, "")}${link.startsWith("/") ? "" : "/"}${link}` : cfg.WEB_ORIGIN);

export function renderEmail(cfg: AppConfig, n: NotifyInput) {
  const url = abs(cfg, n.link);
  const body = (n.body ?? "").slice(0, 800);
  return {
    subject: `[Kazini] ${n.title}`.slice(0, 200),
    text: `${n.title}\n\n${body}\n\nOpen: ${url}\n\nYou get this because of your alert settings on the Devices page. Change them there any time.\n`,
    html: `<div style="font:15px/1.5 system-ui,sans-serif;color:#111;max-width:520px"><h2 style="font-size:17px;margin:0 0 8px">${esc(n.title)}</h2><p style="margin:0 0 16px">${esc(body)}</p><p><a href="${esc(url)}" style="background:#0a0a0a;color:#fff;padding:8px 14px;border-radius:6px;text-decoration:none">Open Kazini</a></p><p style="color:#666;font-size:12px">You get this because of your alert settings on the Devices page.</p></div>`,
  };
}
export const renderPush = (cfg: AppConfig, n: NotifyInput) => JSON.stringify({ title: n.title.slice(0, 120), body: (n.body ?? "").slice(0, 200), url: abs(cfg, n.link), tag: n.event });

export const emailConfigured = (c: AppConfig) => Boolean(c.SMTP_URL || c.SMTP_HOST);
export const pushConfigured = (c: AppConfig) => Boolean(c.VAPID_PUBLIC_KEY && c.VAPID_PRIVATE_KEY);

/** Sliding one-hour window per key. Per process; with several API instances each has its own window. */
class HourlyLimiter {
  private hits = new Map<string, number[]>();
  allow(key: string, max: number, now = Date.now()) {
    const arr = (this.hits.get(key) ?? []).filter((t) => now - t < 3_600_000);
    if (arr.length >= max) { this.hits.set(key, arr); return false; }
    arr.push(now); this.hits.set(key, arr); return true;
  }
}

class Notifier {
  limiter = new HourlyLimiter();
  private transport: { key: string; t: Transporter } | null = null;
  mailer(c: AppConfig): Transporter {
    const key = `${c.SMTP_URL ?? ""}|${c.SMTP_HOST ?? ""}|${c.SMTP_PORT}|${c.SMTP_USER ?? ""}|${c.SMTP_SECURE}`;
    if (this.transport?.key !== key) {
      this.transport = { key, t: c.SMTP_URL ? nodemailer.createTransport(c.SMTP_URL) : nodemailer.createTransport({ host: c.SMTP_HOST, port: c.SMTP_PORT, secure: c.SMTP_SECURE, ...(c.SMTP_USER ? { auth: { user: c.SMTP_USER, pass: c.SMTP_PASS ?? "" } } : {}) }) };
    }
    return this.transport.t;
  }
}
const notifiers = new WeakMap<object, Notifier>();
const notifierOf = (app: FastifyInstance) => { const k = app.kz as object; let n = notifiers.get(k); if (!n) { n = new Notifier(); notifiers.set(k, n); } return n; };

export async function channelsFor(tx: Tx, orgId: string, userId: string, event: NotifyEvent): Promise<Channels> {
  const [p] = await tx.select().from(notificationPrefs).where(and(eq(notificationPrefs.orgId, orgId), eq(notificationPrefs.userId, userId), eq(notificationPrefs.event, event))).limit(1);
  return p ? { inApp: p.inApp, email: p.email, push: p.push } : DEFAULT_CHANNELS[event];
}

/** Deliver one alert to one person on the channels they chose. Reads inside the caller's transaction; sends e-mail and push in the background. */
export async function notifyUser(app: FastifyInstance, tx: Tx, n: NotifyInput): Promise<void> {
  const cfg = app.kz.config as AppConfig;
  const ch = n.force ? { inApp: true, email: true, push: true } : await channelsFor(tx, n.orgId, n.userId, n.event);
  if (ch.inApp) await tx.insert(notifications).values({ orgId: n.orgId, userId: n.userId, kind: n.event, title: n.title, body: n.body ?? "", link: n.link ?? null });
  if (cfg.NOTIFY_WEBHOOK_URL) void fetch(cfg.NOTIFY_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orgId: n.orgId, userId: n.userId, kind: n.event, title: n.title, body: n.body ?? "", link: n.link ?? null }), signal: AbortSignal.timeout(5000) }).catch((e) => app.log.warn({ err: String(e) }, "notification webhook failed"));
  const notifier = notifierOf(app);
  if (ch.email && emailConfigured(cfg)) {
    const [u] = await tx.select({ email: users.email }).from(users).where(eq(users.id, n.userId)).limit(1);
    if (u?.email) {
      if (!notifier.limiter.allow(`e:${n.userId}`, cfg.NOTIFY_EMAIL_PER_HOUR)) app.log.warn({ userId: n.userId }, "e-mail alert rate limit reached; skipped");
      else { const m = renderEmail(cfg, n); void notifier.mailer(cfg).sendMail({ from: cfg.SMTP_FROM, to: u.email, subject: m.subject, text: m.text, html: m.html }).catch((e) => app.log.warn({ err: String(e) }, "e-mail alert failed")); }
    }
  }
  if (ch.push && pushConfigured(cfg)) {
    const subs = await tx.select().from(pushSubscriptions).where(and(eq(pushSubscriptions.orgId, n.orgId), eq(pushSubscriptions.userId, n.userId)));
    for (const s of subs) {
      if (!notifier.limiter.allow(`p:${n.userId}`, cfg.NOTIFY_PUSH_PER_HOUR)) { app.log.warn({ userId: n.userId }, "push alert rate limit reached; skipped"); break; }
      void sendPush(app, cfg, s, renderPush(cfg, n));
    }
  }
}

/** Tests point web-push at a local https push service with a self-signed certificate. */
let pushAgent: import("node:https").Agent | undefined;
export const setPushAgentForTests = (a: import("node:https").Agent | undefined) => { pushAgent = a; };

/** A push endpoint is a URL we will POST to, so in production it must be https on a public host (no loopback, private or link-local addresses). */
export function publicPushEndpoint(raw: string): boolean {
  let u: URL; try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "https:") return false;
  const h = u.hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local") || !h.includes(".") && !h.includes(":")) return false;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (v4) { const [a, b] = [Number(v4[1]), Number(v4[2])]; if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return false; }
  if (h.includes(":") && /^(\[?::1\]?|\[?f[cd]|\[?fe80)/i.test(h)) return false;
  return true;
}

async function sendPush(app: FastifyInstance, cfg: AppConfig, s: typeof pushSubscriptions.$inferSelect, payload: string) {
  try {
    await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { vapidDetails: { subject: cfg.VAPID_SUBJECT, publicKey: cfg.VAPID_PUBLIC_KEY!, privateKey: cfg.VAPID_PRIVATE_KEY! }, TTL: 3600, timeout: 8000, ...(pushAgent ? { agent: pushAgent } : {}) });
    await app.kz.database.withOrg(s.orgId, (tx) => tx.update(pushSubscriptions).set({ lastOkAt: new Date(), failures: 0 }).where(eq(pushSubscriptions.id, s.id)));
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode;
    // The browser says the subscription is gone: forget it. Anything else counts a failure, and a subscription that keeps failing is dropped.
    await app.kz.database.withOrg(s.orgId, async (tx) => {
      if (code === 404 || code === 410 || s.failures >= 4) await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.id, s.id));
      else await tx.update(pushSubscriptions).set({ failures: s.failures + 1 }).where(eq(pushSubscriptions.id, s.id));
    }).catch(() => {});
    app.log.warn({ code }, "push alert failed");
  }
}

export { NOTIFY_EVENTS };
