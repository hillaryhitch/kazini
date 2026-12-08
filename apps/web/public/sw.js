/* Kazini web push: shows the alert the server sent and opens the page it points to. It never fetches anything. */
self.addEventListener("push", (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = { title: "Kazini", body: event.data ? event.data.text() : "" }; }
  const title = typeof d.title === "string" && d.title ? d.title.slice(0, 120) : "Kazini";
  event.waitUntil(self.registration.showNotification(title, { body: typeof d.body === "string" ? d.body.slice(0, 200) : "", tag: typeof d.tag === "string" ? d.tag : "kazini", data: { url: typeof d.url === "string" ? d.url : "/" }, icon: "/icon.svg" }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  // Only ever open a page on this site, whatever the payload says.
  let target = self.location.origin + "/";
  try { const u = new URL(event.notification.data && event.notification.data.url, self.location.origin); if (u.origin === self.location.origin) target = u.href; } catch { /* keep the default */ }
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const c of list) { if (c.url === target && "focus" in c) return c.focus(); }
    return self.clients.openWindow(target);
  }));
});
