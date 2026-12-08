// Pure browser-op handlers with an injected `chrome` so they can be tested without a browser.
// The extension never decides what the agent may do. The Kazini Link app checks permissions, grants and prompts first;
// the extension adds its own limits: web pages only, never password fields, never other extensions' pages, a size cap.
export const MAX_TEXT = 200_000;
export const isWebUrl = (u) => { try { const p = new URL(u).protocol; return p === "http:" || p === "https:"; } catch { return false; } };

export async function tabs(chrome) {
  const list = await chrome.tabs.query({});
  return { tabs: list.filter((t) => isWebUrl(t.url ?? "")).map((t) => ({ id: t.id, title: t.title ?? "", url: t.url, active: !!t.active, windowId: t.windowId })) };
}

async function webTab(chrome, tabId) {
  const t = await chrome.tabs.get(tabId);
  if (!t || !isWebUrl(t.url ?? "")) throw new Error("That tab is not an ordinary web page");
  return t;
}

export async function read(chrome, { tabId, selector }) {
  const t = await webTab(chrome, tabId);
  const [r] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [selector ?? null, MAX_TEXT],
    func: (sel, max) => {
      const root = sel ? document.querySelector(sel) : document.body;
      if (!root) return { text: "", missing: true };
      const clone = root.cloneNode(true);
      clone.querySelectorAll("script,style,noscript,input[type=password],input[type=hidden],[hidden]").forEach((n) => n.remove());
      return { text: (clone.innerText || clone.textContent || "").slice(0, max) };
    },
  });
  return { url: t.url, title: t.title ?? "", ...(r?.result ?? { text: "" }) };
}

export async function fill(chrome, { tabId, fields }) {
  await webTab(chrome, tabId);
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > 50) throw new Error("Give between 1 and 50 fields");
  const [r] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [fields],
    func: (fs) => {
      const done = [], skipped = [];
      for (const f of fs) {
        const el = typeof f.selector === "string" ? document.querySelector(f.selector) : null;
        if (!el || !("value" in el)) { skipped.push({ selector: f.selector, reason: "not found" }); continue; }
        if (el.type === "password" || el.type === "file" || el.autocomplete?.includes("cc-")) { skipped.push({ selector: f.selector, reason: "never filled by an agent" }); continue; }
        el.focus(); el.value = String(f.value ?? "");
        el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
        done.push(f.selector);
      }
      return { done, skipped };
    },
  });
  return r?.result ?? { done: [], skipped: [] };
}

export async function download(chrome, { url, filename }) {
  if (!isWebUrl(url)) throw new Error("Only http and https downloads");
  if (filename && /(^|[\\/])\.\.([\\/]|$)|^[\\/]|^[a-zA-Z]:/.test(filename)) throw new Error("The file name must stay inside the Downloads folder");
  const id = await chrome.downloads.download({ url, filename, saveAs: false, conflictAction: "uniquify" });
  return { downloadId: id };
}

export async function dispatch(chrome, op, args) {
  switch (op) {
    case "browser.tabs": return tabs(chrome);
    case "browser.read": return read(chrome, args);
    case "browser.fill": return fill(chrome, args);
    case "browser.download": return download(chrome, args);
    default: throw new Error(`Unknown operation ${String(op).slice(0, 40)}`);
  }
}
