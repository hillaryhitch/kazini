/**
 * Checks that what a research agent delivered has the structure its prompt asks for (services/api/src/db/seed-data.ts:
 * Researcher, Competitor Analyst, Simulator). Used by tests on both harnesses; each function returns a list of problems,
 * empty when the structure is right. This checks STRUCTURE only (sections, tables, fields, dates, sources, ranges). It cannot
 * tell whether a claim is true: that needs a real model run and a human reader.
 */
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

/** The markdown under a heading (any level, bold or plain) up to the next heading of any level. */
export function section(md: string, name: string): string | null {
  const lines = md.split("\n");
  const re = new RegExp(`^(#{1,6})\\s*(?:\\*\\*)?${name}\\b.*$`, "i");
  const i = lines.findIndex((l) => re.test(l.trim()));
  if (i < 0) return null;
  const out: string[] = [];
  for (const l of lines.slice(i + 1)) { if (/^#{1,6}\s/.test(l)) break; out.push(l); }
  return out.join("\n").trim();
}
const tableHeader = (body: string): string[] | null => {
  const l = body.split("\n").find((x) => x.trim().startsWith("|"));
  return l ? l.split("|").map((c) => c.trim().toLowerCase()).filter(Boolean) : null;
};

export function validateResearcherReport(md: string): string[] {
  const p: string[] = [];
  const answer = section(md, "Answer");
  if (answer === null) p.push("missing the Answer section");
  else {
    if (words(answer) > 120) p.push(`Answer is ${words(answer)} words (max 120)`);
    if (!/\b(high|medium|low)\b[^.\n]*confidence|confidence[^.\n]*\b(high|medium|low)\b/i.test(answer)) p.push("Answer does not state overall confidence (high, medium or low)");
  }
  const findings = section(md, "Findings");
  if (findings === null) p.push("missing the Findings section");
  else {
    const items = findings.split("\n").filter((l) => /^\d+\.\s/.test(l.trim()));
    if (!items.length) p.push("Findings are not a numbered list");
    for (const it of items) {
      if (!/\[\d+\]/.test(it)) p.push(`finding without a source link: "${it.slice(0, 60)}"`);
      if (!/confidence/i.test(it)) p.push(`finding without its own confidence: "${it.slice(0, 60)}"`);
    }
  }
  const conflicts = section(md, "Conflicts between sources");
  if (conflicts === null) p.push("missing the Conflicts between sources section");
  else if (!/none found/i.test(conflicts)) {
    const h = tableHeader(conflicts);
    if (!h) p.push("Conflicts between sources is not a table");
    else for (const c of ["claim", "source a", "source b", "assessment"]) if (!h.includes(c)) p.push(`conflicts table has no "${c}" column`);
  }
  if (section(md, "Method") === null) p.push("missing the Method section");
  const sources = section(md, "Sources");
  if (sources === null) p.push("missing the Sources section");
  else {
    const rows = sources.split("\n").filter((l) => /^\[?\d+[\].]/.test(l.trim()));
    if (!rows.length) p.push("Sources are not numbered");
    for (const r of rows) {
      if (!/https?:\/\//.test(r)) p.push(`source without a URL: "${r.slice(0, 60)}"`);
      if (!/\d{4}-\d{2}-\d{2}/.test(r)) p.push(`source without a retrieval date: "${r.slice(0, 60)}"`);
    }
    // every [n] cited in the findings must exist in Sources
    const have = new Set(rows.map((r) => /^\[?(\d+)/.exec(r.trim())![1]));
    for (const m of (findings ?? "").matchAll(/\[(\d+)\]/g)) if (!have.has(m[1]!)) p.push(`finding cites [${m[1]}] which is not in Sources`);
  }
  return p;
}

const SEGMENTS = ["direct", "adjacent", "emerging"];
const VALUES = ["yes", "partial", "no", "unknown"];
export function validateMarketMap(raw: unknown): string[] {
  const p: string[] = [];
  const m = raw as Record<string, any> | null;
  if (!m || typeof m !== "object") return ["market map is not an object"];
  if (typeof m.market !== "string" || !m.market) p.push("market is missing");
  if (!ISO.test(String(m.asOf ?? ""))) p.push("asOf is not YYYY-MM-DD");
  for (const a of ["x", "y"]) for (const k of ["label", "low", "high"]) if (typeof m.axes?.[a]?.[k] !== "string") p.push(`axes.${a}.${k} is missing`);
  const cited = (c: any, where: string) => {
    if (!c || typeof c.value !== "string" || !c.value) p.push(`${where} has no value`);
    else if (typeof c.source !== "string" || !/^https?:\/\//.test(c.source)) p.push(`${where} has no source URL`);
    if (!ISO.test(String(c?.retrieved ?? ""))) p.push(`${where} has no retrieval date`);
  };
  const cos: any[] = Array.isArray(m.companies) ? m.companies : [];
  if (cos.length < 4) p.push(`only ${cos.length} companies (the method asks for 6-12; a map with fewer than 4 is not a map)`);
  for (const c of cos) {
    const n = `company "${c?.name}"`;
    if (!c?.name || !/^https?:\/\//.test(String(c.url ?? ""))) p.push(`${n} has no name or url`);
    if (!SEGMENTS.includes(c?.segment)) p.push(`${n} has an invalid segment`);
    for (const k of ["x", "y"]) if (typeof c?.[k] !== "number" || c[k] < 0 || c[k] > 100) p.push(`${n}.${k} is not a number from 0 to 100`);
    cited(c?.positioning, `${n}.positioning`); cited(c?.pricing, `${n}.pricing`); cited(c?.funding, `${n}.funding`);
    for (const k of ["products", "news"]) { if (!Array.isArray(c?.[k])) p.push(`${n}.${k} is not a list`); else c[k].forEach((x: any, i: number) => cited(x, `${n}.${k}[${i}]`)); }
  }
  const feats: string[] = Array.isArray(m.features) ? m.features : [];
  if (!feats.length) p.push("no features to compare");
  const cmp: any[] = Array.isArray(m.comparison) ? m.comparison : [];
  for (const c of cos) {
    const row = cmp.find((r) => r?.company === c?.name);
    if (!row) { p.push(`no comparison row for ${c?.name}`); continue; }
    for (const f of feats) {
      const cell = (row.cells ?? []).find((x: any) => x?.feature === f);
      if (!cell) { p.push(`comparison for ${c.name} lacks "${f}" (every company needs the same features)`); continue; }
      if (!VALUES.includes(cell.value)) p.push(`comparison ${c.name}/${f} value must be yes, partial, no or unknown`);
      if (!/^https?:\/\//.test(String(cell.source ?? "")) || !ISO.test(String(cell.retrieved ?? ""))) p.push(`comparison ${c.name}/${f} lacks a source URL or retrieval date`);
    }
  }
  return p;
}
export function validateCompetitorSummary(md: string): string[] {
  const lines = md.trim().split("\n").filter((l) => l.trim());
  return lines.length >= 5 ? [] : [`the written result starts with ${lines.length} lines; the method asks for a 5-line summary of what the map shows and the biggest white space`];
}

export function validateSimulation(raw: unknown, report: string): string[] {
  const p: string[] = [];
  const s = raw as Record<string, any> | null;
  if (!s || typeof s !== "object") return ["simulation is not an object"];
  if (typeof s.question !== "string" || !s.question) p.push("question is missing");
  if (!ISO.test(String(s.asOf ?? ""))) p.push("asOf is not YYYY-MM-DD");
  if (typeof s.seed !== "number") p.push("seed is missing (runs must reproduce)");
  if (typeof s.code !== "string" || s.code.length < 20) p.push("code is missing (the model must be re-runnable)");
  if (!s.inputs || typeof s.inputs !== "object") p.push("inputs are missing");
  const a: any[] = Array.isArray(s.assumptions) ? s.assumptions : [];
  if (!a.length) p.push("no assumptions listed");
  for (const x of a) {
    if (!x?.name) p.push("an assumption has no name");
    if (x?.kind !== "data" && x?.kind !== "assumption") p.push(`assumption "${x?.name}" is neither data nor assumption`);
    if (![x?.base, x?.low, x?.high].every((v) => typeof v === "number")) p.push(`assumption "${x?.name}" lacks base, low and high`);
    else if (!(x.low <= x.base && x.base <= x.high)) p.push(`assumption "${x?.name}" has base outside its low-high range`);
    if (!x?.source) p.push(`assumption "${x?.name}" has no source or reasoning`);
  }
  const r = s.results;
  if (!r || typeof r !== "object") p.push("results are missing");
  else {
    if (!(r.draws >= 5000)) p.push("fewer than 5,000 draws");
    if (!(r.worstP10 <= r.baseP50 && r.baseP50 <= r.bestP90)) p.push("worst (P10), base (P50) and best (P90) are not in order");
    if (typeof r.probBelowCurrentRevenue !== "number" || r.probBelowCurrentRevenue < 0 || r.probBelowCurrentRevenue > 1) p.push("the outcome probability is not between 0 and 1");
    if (!Array.isArray(r.sensitivity) || !r.sensitivity.length) p.push("no sensitivity ranking");
    else for (let i = 1; i < r.sensitivity.length; i++) if (r.sensitivity[i].swing > r.sensitivity[i - 1].swing) { p.push("sensitivity is not ranked from the largest swing"); break; }
  }
  if (!/not a (forecast|prediction)/i.test(JSON.stringify(s) + report)) p.push("never says the result is a projection, not a forecast or prediction");
  for (const name of ["Question", "Assumptions", "Results", "What matters most", "How to read this", "Reproduce"]) if (section(report, name) === null) p.push(`report is missing the ${name} section`);
  const ass = section(report, "Assumptions");
  if (ass !== null && !/data/i.test(tableHeader(ass)?.join(" ") ?? "") ) p.push("the Assumptions table has no Data/Assumption column");
  const res = section(report, "Results");
  if (res !== null) for (const k of ["worst", "base", "best"]) if (!new RegExp(k, "i").test(res)) p.push(`Results table has no ${k} case`);
  return p;
}
