/**
 * Deterministic deliverables for the offline model and the fake OpenCode CLI: the structured outputs the web app renders
 * (cited report, market map, simulation model, analysis table + chart). Pure functions of their inputs, so the native
 * scripts and the OpenCode stand-in produce the same formats and the e2e can assert them on both harnesses.
 */
export interface Source { title: string; url: string }
export interface DCtx { topic: string; today: string; sources: Source[] }

const cite = (s: Array<{ title: string; url: string }>, i: number) => s[i] ?? { title: "Example source", url: `https://example.com/source-${i + 1}` };

export const SIM_CODE = `function rng(a){return function(){a|=0;a=a+0x6D2B79F5|0;let t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}}
const r=rng($input.seed);
const tri=(lo,b,hi)=>{const u=r();const c=(b-lo)/(hi-lo);return u<c?lo+Math.sqrt(u*(hi-lo)*(b-lo)):hi-Math.sqrt((1-u)*(hi-lo)*(hi-b))};
const run=(e,ch,draws)=>{const out=[];for(let i=0;i<draws;i++){const el=Array.isArray(e)?tri(e[0],e[1],e[2]):e;const c=Array.isArray(ch)?tri(ch[0],ch[1],ch[2]):ch;out.push($input.revenue*(1+$input.priceRise/100)*(1+el*$input.priceRise/100-c))}out.sort((a,b)=>a-b);return out};
const q=(o,p)=>o[Math.floor(p*(o.length-1))];
const all=run($input.elasticity,$input.extraChurn,$input.draws);
const base=q(all,.5);
const sens=[["Price elasticity of volume",run([$input.elasticity[0],$input.elasticity[0],$input.elasticity[0]],$input.extraChurn[1],2000),run([$input.elasticity[2],$input.elasticity[2],$input.elasticity[2]],$input.extraChurn[1],2000)],["Extra churn from the rise",run($input.elasticity[1],$input.extraChurn[0],2000),run($input.elasticity[1],$input.extraChurn[2],2000)]].map(([n,a,b])=>({input:n,swing:Math.abs(q(a,.5)-q(b,.5))})).sort((x,y)=>y.swing-x.swing);
const rd=x=>Math.round(x*100)/100;
return {draws:all.length,worstP10:rd(q(all,.1)),baseP50:rd(base),bestP90:rd(q(all,.9)),probBelowCurrentRevenue:rd(all.filter(x=>x<$input.revenue).length/all.length),sensitivity:sens.map(s=>({input:s.input,swing:rd(s.swing)}))};`;

export const SIM_INPUT = { seed: 42, draws: 5000, priceRise: 5, elasticity: [-1.2, -0.6, -0.2], extraChurn: [0, 0.01, 0.03], revenue: 100 };

export function deepReportFrom(c: DCtx, calcIn?: { mean: number; spread: number }): string {
  const s = c.sources;
  const calc = calcIn ?? { mean: 2.75, spread: 1.3 };
  const [a, b, d] = [cite(s, 0), cite(s, 1), cite(s, 2)];
  return `# Answer\n${c.topic}: the two independent estimates differ, so the overall conclusion is held with **medium** confidence.\n\n## Findings\n1. The primary source reports a lower estimate [1]. Confidence: medium.\n2. An independent analysis reports a higher estimate [2]. Confidence: medium.\n3. The mean of the two is ${calc.mean} and they differ by ${calc.spread} (computed in the sandbox) [1][2]. Confidence: low, because definitions may differ.\n\n## Conflicts between sources\n| Claim | Source A | Source B | Assessment |\n|---|---|---|---|\n| Headline estimate | 2.1 [1] | 3.4 [2] | Gap of ${calc.spread}; check whether [1] excludes some costs. Unresolved without the raw data. |\n\n## Method\n2 searches, 1 page read; sub-questions: primary figures, independent agreement. Paywalled material was not accessed.\n\n## Sources\n[1] ${a.title}, retrieved ${c.today} (${a.url})\n[2] ${b.title}, retrieved ${c.today} (${b.url})\n[3] ${d.title}, retrieved ${c.today} (${d.url})`;
}

export function marketMapFrom(c: DCtx) {
  const s = c.sources;
  const f = (i: number, v: string) => ({ value: v, source: cite(s, i).url, retrieved: c.today });
  const feats = ["Free tier", "API access", "Mobile app", "Enterprise SSO"];
  const names: Array<[string, number, number, "direct" | "adjacent" | "emerging"]> = [["Competitor A", 25, 70, "direct"], ["Competitor B", 70, 55, "direct"], ["Competitor C", 85, 30, "adjacent"], ["Competitor D", 40, 85, "emerging"]];
  return {
    market: c.topic, asOf: c.today,
    axes: { x: { label: "Product breadth", low: "Narrow", high: "Broad" }, y: { label: "Price transparency", low: "Opaque", high: "Transparent" } },
    companies: names.map(([name, x, y, segment], i) => ({ name, url: cite(s, i).url, x, y, segment, positioning: f(i, "Positioning as stated on its site"), products: [f(i, "Core product")], pricing: i === 2 ? f(i, "not public") : f(i, "Published tiers"), funding: f(i, "not public"), news: [f(i, "Recent announcement")] })),
    features: feats,
    comparison: names.map(([name], i) => ({ company: name, cells: feats.map((feature, j) => ({ feature, value: (["yes", "partial", "no", "unknown"] as const)[(i + j) % 4], source: cite(s, i).url, retrieved: c.today })) })),
  };
}

export function simArtifactFrom(c: DCtx, res: Record<string, any>) {
  return {
    question: c.topic, asOf: c.today, seed: SIM_INPUT.seed,
    assumptions: [
      { name: "Price rise (%)", kind: "assumption", base: 5, low: 5, high: 5, source: "The proposal being tested" },
      { name: "Price elasticity of volume", kind: "assumption", base: -0.6, low: -1.2, high: -0.2, source: "Wide range on purpose; no company data used" },
      { name: "Extra churn from the rise", kind: "assumption", base: 0.01, low: 0, high: 0.03, source: "Analyst judgement" },
      { name: "Current monthly revenue (index)", kind: "data", base: 100, low: 100, high: 100, source: "Taken from the request (index = 100)" },
    ],
    code: SIM_CODE, inputs: SIM_INPUT, results: res, note: "A conditional projection from the stated assumptions, not a forecast.",
  };
}

export function simReportFrom(c: DCtx, r: Record<string, any>): string {
  const top = r.sensitivity?.[0];
  return `# ${c.topic}\n\n**This is a conditional projection from stated assumptions, not a forecast.**\n\n## Question\n${c.topic}. Outcome metric: monthly revenue index (today = 100) over the next 12 months.\n\n## Assumptions\n| Item | Data or assumption | Base (low to high) |\n|---|---|---|\n| Price rise | Assumption | 5% |\n| Price elasticity of volume | Assumption | -0.6 (-1.2 to -0.2) |\n| Extra churn | Assumption | 1% (0% to 3%) |\n| Current revenue | Data (from the request) | 100 (index) |\n\n## Results (index, today = 100)\n| Case | Value | Meaning |\n|---|---|---|\n| Worst (P10) | ${r.worstP10} | 1 in 10 draws is this low or lower |\n| Base (P50) | ${r.baseP50} | median draw |\n| Best (P90) | ${r.bestP90} | 1 in 10 draws is this high or higher |\n\nChance of ending below today's level: ${Math.round((r.probBelowCurrentRevenue ?? 0) * 100)}%.\n\n## What matters most\n${(r.sensitivity ?? []).map((s: any, i: number) => `${i + 1}. ${s.input} (swing ${s.swing})`).join("\n")}\n\n## How to read this\nThe answer depends most on ${top?.input ?? "the elasticity assumption"}. Change that assumption and re-run; the model and seed are saved as an artifact.\n\n## Reproduce\nArtifact simulation.json, seed ${SIM_INPUT.seed}, ${r.draws ?? SIM_INPUT.draws} draws.`;
}

/** A table plus a chart spec, as a Data Analyst run saves it (`data` artifact). */
export function analysisFrom(c: DCtx) {
  const rows = [["Nairobi", 412], ["Mombasa", 238], ["Kisumu", 167], ["Nakuru", 154], ["Eldoret", 121]];
  return {
    title: c.topic, asOf: c.today,
    table: { columns: ["Town", "Till turnover (KES m)"], rows },
    chart: { type: "bar", x: "Town", y: "Till turnover (KES m)", series: [{ name: "Till turnover (KES m)", points: rows.map(([x, y]) => ({ x, y })) }] },
    notes: ["Synthetic figures from the offline model; not real data."],
  };
}
export function analysisReportFrom(c: DCtx): string {
  const a = analysisFrom(c);
  return `# ${c.topic}\n\n## Finding\nNairobi leads till turnover; the top two towns account for ${Math.round(((412 + 238) / a.table.rows.reduce((t, r) => t + (r[1] as number), 0)) * 100)}% of the total.\n\n## Table\n| Town | Till turnover (KES m) |\n|---|---|\n${a.table.rows.map((r) => `| ${r[0]} | ${r[1]} |`).join("\n")}\n\n## Chart\nBar chart of turnover by town, saved as data (analysis.json).\n\n## Caveats\nSynthetic figures from the offline model; not real data.`;
}
