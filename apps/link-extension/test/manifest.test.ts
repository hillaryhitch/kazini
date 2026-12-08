import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
const m = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
describe("manifest", () => {
  it("is MV3, asks only for what it uses, and ships no remote code", () => {
    expect(m.manifest_version).toBe(3);
    expect([...m.permissions].sort()).toEqual(["downloads", "nativeMessaging", "scripting", "storage", "tabs"]);
    expect(m.content_security_policy.extension_pages).not.toMatch(/unsafe|https?:/);
    expect(m.background.service_worker).toBe("src/background.js");
  });
});
