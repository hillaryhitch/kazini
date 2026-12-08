import { CATEGORY_PALETTES } from "@/components/kz/portrait";
import { TEMPLATES } from "@/lib/mock/fixtures";

describe("demo catalogue", () => {
  it("has Recruiter and Network Monitor alongside Finance, Legal and Copywriter, each with a CV and a palette", () => {
    const by = Object.fromEntries(TEMPLATES.map((t) => [t.name, t]));
    for (const n of ["Recruiter", "Network Monitor", "Finance", "Legal", "Copywriter"]) {
      const t = by[n];
      expect(t, n).toBeTruthy();
      expect(t!.skills.length).toBeGreaterThan(2);
      expect(CATEGORY_PALETTES[t!.category]).toBeTruthy();
    }
    expect(by["Recruiter"]!.category).toBe("people");
    expect(by["Network Monitor"]!.category).toBe("network");
    expect(by["Recruiter"]!.evalReport?.passRate).toBeGreaterThan(0.8);
    expect(TEMPLATES).toHaveLength(21);
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
describe("installer stubs served by the web app", () => {
  it("are byte-identical to the ones in apps/link/install", () => {
    for (const f of ["install.sh", "install.ps1"]) expect(readFileSync(join(__dirname, "../public/install", f), "utf8")).toBe(readFileSync(join(__dirname, "../../link/install", f), "utf8"));
  });
});
