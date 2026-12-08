/** Browser side of web push: register the service worker, ask permission, subscribe with the server's VAPID key, and tell the server. */
export function urlBase64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
export interface PushEnv {
  serviceWorker?: { register(url: string): Promise<{ pushManager: { subscribe(o: { userVisibleOnly: boolean; applicationServerKey: Uint8Array<ArrayBuffer> }): Promise<{ toJSON(): { endpoint?: string; keys?: { p256dh?: string; auth?: string } }; endpoint: string; unsubscribe(): Promise<boolean> }>; getSubscription(): Promise<{ endpoint: string; unsubscribe(): Promise<boolean> } | null> } }> };
  requestPermission?: () => Promise<NotificationPermission | string>;
}
export const pushSupported = () => typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

export async function enablePush(vapidPublicKey: string, send: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) => Promise<unknown>, env: PushEnv = {}): Promise<"enabled" | "denied"> {
  const sw = env.serviceWorker ?? navigator.serviceWorker;
  const perm = await (env.requestPermission ?? (() => Notification.requestPermission()))();
  if (perm !== "granted") return "denied";
  const reg = await sw.register("/sw.js");
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(vapidPublicKey) });
  const j = sub.toJSON();
  if (!j.endpoint || !j.keys?.p256dh || !j.keys?.auth) throw new Error("This browser did not give a usable push subscription");
  await send({ endpoint: j.endpoint, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth } });
  return "enabled";
}
export async function disablePush(send: (endpoint: string) => Promise<unknown>, env: PushEnv = {}): Promise<boolean> {
  const sw = env.serviceWorker ?? navigator.serviceWorker;
  const reg = await sw.register("/sw.js");
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return false;
  await send(sub.endpoint);
  await sub.unsubscribe();
  return true;
}
