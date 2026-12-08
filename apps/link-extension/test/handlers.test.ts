import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shipped in the extension
import { dispatch, isWebUrl, MAX_TEXT } from "../src/handlers.js";

/** A fake chrome whose scripting.executeScript runs the injected function against a real DOM (jsdom). */
function fake(html: string, url = "https://shop.example/cart") {
  const dom = new JSDOM(html, { url });
  const g = globalThis as unknown as Record<string, unknown>;
  const downloads: unknown[] = [];
  const chrome = {
    tabs: {
      query: async () => [{ id: 1, title: "Cart", url, active: true, windowId: 1 }, { id: 2, title: "Settings", url: "chrome://settings", windowId: 1 }, { id: 3, title: "Ext", url: "chrome-extension://abc/p.html", windowId: 1 }],
      get: async (id: number) => (id === 1 ? { id, url, title: "Cart" } : { id, url: "chrome://settings" }),
    },
    scripting: { executeScript: async ({ func, args }: { func: (...a: unknown[]) => unknown; args: unknown[] }) => { g.document = dom.window.document; g.Event = dom.window.Event; return [{ result: func(...args) }]; } },
    downloads: { download: async (o: unknown) => { downloads.push(o); return 7; } },
  };
  return { chrome, dom, downloads };
}

describe("extension handlers", () => {
  it("lists only ordinary web tabs, never chrome:// or extension pages", async () => {
    const { chrome } = fake("<p>x</p>");
    const r = await dispatch(chrome, "browser.tabs", {});
    expect(r.tabs.map((t: { id: number }) => t.id)).toEqual([1]);
  });
  it("reads page text without scripts, hidden inputs or passwords, and caps the size", async () => {
    const { chrome } = fake(`<body><h1>Cart</h1><script>alert(1)</script><input type="password" value="hunter2"><input type="hidden" value="csrf"><p>Total 10</p><div id="big">${"a".repeat(MAX_TEXT + 50)}</div></body>`);
    const r = await dispatch(chrome, "browser.read", { tabId: 1 });
    expect(r.text).toContain("Total 10"); expect(r.text).not.toContain("alert(1)"); expect(r.text).not.toContain("hunter2"); expect(r.text).not.toContain("csrf");
    expect(r.text.length).toBeLessThanOrEqual(MAX_TEXT);
    expect((await dispatch(chrome, "browser.read", { tabId: 1, selector: "#nope" })).missing).toBe(true);
    await expect(dispatch(chrome, "browser.read", { tabId: 2 })).rejects.toThrow(/not an ordinary web page/);
  });
  it("fills text fields, and refuses password, file and card fields", async () => {
    const { chrome, dom } = fake(`<input id="n"><input id="p" type="password"><input id="f" type="file"><input id="c" autocomplete="cc-number">`);
    const r = await dispatch(chrome, "browser.fill", { tabId: 1, fields: [{ selector: "#n", value: "Grace" }, { selector: "#p", value: "x" }, { selector: "#f", value: "x" }, { selector: "#c", value: "4111" }, { selector: "#missing", value: "x" }] });
    expect(r.done).toEqual(["#n"]);
    expect(r.skipped.map((s: { selector: string }) => s.selector).sort()).toEqual(["#c", "#f", "#missing", "#p"]);
    expect((dom.window.document.getElementById("n") as HTMLInputElement).value).toBe("Grace");
    expect((dom.window.document.getElementById("p") as HTMLInputElement).value).toBe("");
    await expect(dispatch(chrome, "browser.fill", { tabId: 1, fields: [] })).rejects.toThrow(/between 1 and 50/);
  });
  it("downloads http(s) only and keeps file names inside Downloads", async () => {
    const { chrome, downloads } = fake("");
    expect(await dispatch(chrome, "browser.download", { url: "https://x.example/a.pdf", filename: "a.pdf" })).toEqual({ downloadId: 7 });
    expect(downloads[0]).toMatchObject({ saveAs: false, conflictAction: "uniquify" });
    await expect(dispatch(chrome, "browser.download", { url: "file:///etc/passwd" })).rejects.toThrow();
    await expect(dispatch(chrome, "browser.download", { url: "https://x.example/a", filename: "../../.ssh/authorized_keys" })).rejects.toThrow(/inside the Downloads/);
    await expect(dispatch(chrome, "browser.download", { url: "https://x.example/a", filename: "/etc/passwd" })).rejects.toThrow();
    await expect(dispatch(chrome, "browser.download", { url: "https://x.example/a", filename: "C:\\Windows\\x" })).rejects.toThrow();
  });
  it("rejects unknown operations", async () => {
    await expect(dispatch(fake("").chrome, "browser.eval", {})).rejects.toThrow(/Unknown operation/);
    expect(isWebUrl("javascript:alert(1)")).toBe(false);
  });
});
