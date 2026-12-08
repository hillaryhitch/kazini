/** Alert preferences, web-push subscriptions and a test button (docs/DESKTOP-LINK.md section 10). */
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { NOTIFY_EVENTS, notificationPrefs, pushSubscriptions } from "../db/schema.js";
import { requireOrg } from "../lib/auth.js";
import { badRequest, parse } from "../lib/errors.js";
import { DEFAULT_CHANNELS, publicPushEndpoint, EVENT_LABEL, emailConfigured, notifyUser, pushConfigured } from "../lib/notify.js";

const Pref = z.object({ event: z.enum(NOTIFY_EVENTS as [string, ...string[]]), inApp: z.boolean(), email: z.boolean(), push: z.boolean() });

export async function notificationRoutes(app: FastifyInstance) {
  const { database, config } = app.kz;

  app.get("/v1/notifications/prefs", { config: { permission: "hires.request" } }, async (req) => {
    const a = requireOrg(req);
    return database.withOrg(a.orgId, async (tx) => {
      const rows = await tx.select().from(notificationPrefs).where(and(eq(notificationPrefs.orgId, a.orgId), eq(notificationPrefs.userId, a.userId!)));
      const subs = await tx.select({ id: pushSubscriptions.id }).from(pushSubscriptions).where(and(eq(pushSubscriptions.orgId, a.orgId), eq(pushSubscriptions.userId, a.userId!)));
      return {
        prefs: NOTIFY_EVENTS.map((event) => { const r = rows.find((x) => x.event === event); const c = r ? { inApp: r.inApp, email: r.email, push: r.push } : DEFAULT_CHANNELS[event]; return { event, label: EVENT_LABEL[event], ...c, custom: !!r }; }),
        emailAvailable: emailConfigured(config), pushAvailable: pushConfigured(config), vapidPublicKey: config.VAPID_PUBLIC_KEY ?? null, pushSubscriptions: subs.length,
      };
    });
  });

  app.put("/v1/notifications/prefs", { config: { permission: "hires.request", action: "notifications.prefs.update" } }, async (req) => {
    const a = requireOrg(req);
    const b = parse(z.object({ prefs: z.array(Pref).min(1).max(NOTIFY_EVENTS.length) }), req.body);
    await database.withOrg(a.orgId, async (tx) => {
      for (const p of b.prefs) {
        await tx.insert(notificationPrefs).values({ orgId: a.orgId, userId: a.userId!, event: p.event as never, inApp: p.inApp, email: p.email, push: p.push })
          .onConflictDoUpdate({ target: [notificationPrefs.orgId, notificationPrefs.userId, notificationPrefs.event], set: { inApp: p.inApp, email: p.email, push: p.push } });
      }
    });
    req.audit = { targetType: "notification_prefs", targetId: a.userId!, data: { events: b.prefs.map((p) => p.event) } };
    return { ok: true };
  });

  app.post("/v1/notifications/push/subscribe", { config: { permission: "hires.request", action: "notifications.push.subscribe" } }, async (req) => {
    const a = requireOrg(req);
    if (!pushConfigured(config)) throw badRequest("Web push is not configured on this server");
    const b = parse(z.object({ endpoint: z.string().url().max(2000), keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(100) }) }), req.body);
    // The server will POST to this URL: https and a public host in production. Outside production any https URL is accepted so a local test push service works.
    if (config.isProd ? !publicPushEndpoint(b.endpoint) : !/^https:\/\//.test(b.endpoint)) throw badRequest("The push endpoint must be an https URL on a public host");
    await database.withOrg(a.orgId, (tx) => tx.insert(pushSubscriptions).values({ orgId: a.orgId, userId: a.userId!, endpoint: b.endpoint, p256dh: b.keys.p256dh, auth: b.keys.auth, userAgent: String(req.headers["user-agent"] ?? "").slice(0, 200) })
      .onConflictDoUpdate({ target: [pushSubscriptions.orgId, pushSubscriptions.userId, pushSubscriptions.endpoint], set: { p256dh: b.keys.p256dh, auth: b.keys.auth, failures: 0 } }));
    req.audit = { targetType: "push_subscription", targetId: a.userId!, data: {} };
    return { ok: true };
  });

  app.post("/v1/notifications/push/unsubscribe", { config: { permission: "hires.request", action: "notifications.push.unsubscribe" } }, async (req) => {
    const a = requireOrg(req);
    const b = parse(z.object({ endpoint: z.string().max(2000) }), req.body);
    await database.withOrg(a.orgId, (tx) => tx.delete(pushSubscriptions).where(and(eq(pushSubscriptions.orgId, a.orgId), eq(pushSubscriptions.userId, a.userId!), eq(pushSubscriptions.endpoint, b.endpoint))));
    return { ok: true };
  });

  app.post("/v1/notifications/test", { config: { permission: "hires.request", action: "notifications.test", rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req) => {
    const a = requireOrg(req);
    await database.withOrg(a.orgId, (tx) => notifyUser(app, tx, { orgId: a.orgId, userId: a.userId!, event: "device", title: "Test alert from Kazini", body: "If you can read this, this channel works.", link: "/devices", force: true }));
    return { ok: true };
  });
}
