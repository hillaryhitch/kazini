import { dispatch } from "./handlers.js";
// One native-messaging connection to the Kazini Link app. If the app is not running or the host is not installed, Chrome closes it and we retry.
const HOST = "com.kazini.link";
let port = null;
function connect() {
  try { port = chrome.runtime.connectNative(HOST); } catch { port = null; return; }
  chrome.storage.session?.set({ connected: true });
  port.onMessage.addListener(async (msg) => {
    if (!msg || typeof msg.id !== "string") return;
    try { port.postMessage({ id: msg.id, ok: true, data: await dispatch(chrome, msg.op, msg.args ?? {}) }); }
    catch (e) { port.postMessage({ id: msg.id, ok: false, error: { message: String(e?.message ?? e).slice(0, 300) } }); }
  });
  port.onDisconnect.addListener(() => { port = null; chrome.storage.session?.set({ connected: false }); setTimeout(connect, 5000); });
}
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
