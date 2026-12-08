import { readFileSync } from "node:fs";
import { join } from "node:path";

/** WCAG 2.x contrast of the design tokens in src/app/globals.css, light and dark. Text >= 4.5:1, controls and focus >= 3:1. */
const css = readFileSync(join(__dirname, "../src/app/globals.css"), "utf8");
const block = (sel: string) => {
  const i = css.indexOf(sel + " {");
  const body = css.slice(i, css.indexOf("\n}", i));
  return Object.fromEntries([...body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
};
const themes = { light: block(":root"), dark: { ...block(":root"), ...block(".dark") } } as Record<string, Record<string, string>>;

function rgb(v: string, under?: [number, number, number]): [number, number, number] {
  let m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) return [0, 2, 4].map((i) => parseInt(m![1]!.slice(i, i + 2), 16)) as [number, number, number];
  m = /^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\/\s*([\d.]+)\s*\)$/.exec(v) as RegExpExecArray | null;
  if (m) { const a = Number(m[4]); const base = under ?? [255, 255, 255]; return [1, 2, 3].map((i, k) => Math.round(Number(m![i]) * a + base[k]! * (1 - a))) as [number, number, number]; }
  throw new Error(`unsupported colour ${v}`);
}
const lum = ([r, g, b]: [number, number, number]) => { const f = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const ratio = (a: [number, number, number], b: [number, number, number]) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };

describe.each(Object.keys(themes))("design tokens contrast (%s)", (name) => {
  const t = themes[name]!;
  const c = (k: string, under?: string) => rgb(t[k]!, under ? rgb(t[under]!) : undefined);
  const grounds = ["bg", "surface", "surface-2"];

  it("body text tiers pass AA (4.5:1) on every ground", () => {
    for (const fg of ["fg", "fg-muted", "fg-subtle"]) for (const g of grounds) expect(ratio(c(fg), c(g)), `${fg} on ${g}`).toBeGreaterThanOrEqual(4.5);
    expect(ratio(c("fg-subtle"), c("surface-3")), "fg-subtle on surface-3").toBeGreaterThanOrEqual(4.5);
  });
  it("primary button and active pills: accent-fg on accent and accent-hover pass AA", () => {
    expect(ratio(c("accent-fg"), c("accent"))).toBeGreaterThanOrEqual(4.5);
    expect(ratio(c("accent-fg"), c("accent-hover"))).toBeGreaterThanOrEqual(4.5);
    expect(ratio(c("danger-fg"), c("danger")), "danger button label").toBeGreaterThanOrEqual(4.5);
    expect(ratio(c("accent-text"), c("accent-soft"))).toBeGreaterThanOrEqual(4.5);
    expect(ratio(c("accent-text"), c("surface"))).toBeGreaterThanOrEqual(4.5);
  });
  it("state colours are readable as text on their tint and on the page (AA)", () => {
    for (const k of ["success", "warning", "danger", "info"]) {
      expect(ratio(c(k), c(`${k}-soft`)), `${k} on ${k}-soft`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(c(k), c("surface")), `${k} on surface`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(c(k), c("bg")), `${k} on bg`).toBeGreaterThanOrEqual(4.5);
    }
  });
  it("controls: input/checkbox/toggle borders and the focus ring reach 3:1 against the surfaces they sit on", () => {
    for (const g of ["bg", "surface"]) {
      expect(ratio(c("border-control"), c(g)), `border-control on ${g}`).toBeGreaterThanOrEqual(3);
      expect(ratio(c("ring", g), c(g)), `ring on ${g}`).toBeGreaterThanOrEqual(3);
    }
    expect(ratio(c("accent"), c("bg")), "primary button against the page").toBeGreaterThanOrEqual(3);
  });
  it("placeholder and disabled tiers (fg-faint) are decorative only: documented as below AA, never used for required text", () => {
    expect(ratio(c("fg-faint"), c("surface"))).toBeGreaterThanOrEqual(2.5);
  });
  it("chart series and portraits stay legible: chart-1 and chart-2 reach 3:1 on the surface", () => {
    expect(ratio(c("chart-1"), c("surface"))).toBeGreaterThanOrEqual(3);
    expect(ratio(c("chart-2"), c("surface"))).toBeGreaterThanOrEqual(3);
  });
  it("is black and white: no hue in the neutral tokens (only the semantic state colours carry colour)", () => {
    for (const k of ["bg", "surface", "surface-2", "surface-3", "border", "border-strong", "fg", "fg-muted", "fg-subtle", "accent", "accent-hover", "accent-soft", "accent-fg", "chart-1", "chart-2"]) {
      const [r, g, b] = rgb(t[k]!);
      expect(Math.max(r, g, b) - Math.min(r, g, b), `${k} ${t[k]}`).toBeLessThanOrEqual(2);
    }
  });
});
