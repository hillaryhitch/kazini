/**
 * Workflow expression helpers ({{ ... }}), mirroring §7: `$json.field`, `$node["Name"].json.field`,
 * `$trigger.body.x`, plus `$now`. Path access only: no operators, calls or eval.
 */
export interface Segment { kind: "text" | "expr"; value: string; start: number; end: number; error?: string }

const ROOTS = ["$json", "$node", "$trigger", "$now", "$input"] as const;
const PATH_RE = /^(\$json|\$trigger|\$input|\$now|\$node\[\s*"(?:[^"\\]|\\.)+"\s*\]\.json)((?:\.[A-Za-z_$][\w$]*|\[\d+\]|\["(?:[^"\\]|\\.)*"\])*)$/;

export function validateExpression(expr: string): { ok: true } | { ok: false; error: string } {
  const e = expr.trim();
  if (!e) return { ok: false, error: "Empty expression" };
  if (!ROOTS.some((r) => e.startsWith(r))) return { ok: false, error: `Start with ${ROOTS.slice(0, 3).join(", ")} or $now` };
  if (e.startsWith("$now") && e !== "$now") return { ok: false, error: "$now takes no path" };
  if (!PATH_RE.test(e)) {
    if (/[()+\-*/=<>!&|;]/.test(e)) return { ok: false, error: "Only field paths are allowed (no operators or calls)" };
    if (e.startsWith("$node") && !/^\$node\[\s*"/.test(e)) return { ok: false, error: 'Use $node["Step name"].json.field' };
    return { ok: false, error: "Invalid path" };
  }
  return { ok: true };
}

export function tokenize(text: string): Segment[] {
  const out: Segment[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{{", i);
    if (open === -1) { out.push({ kind: "text", value: text.slice(i), start: i, end: text.length }); break; }
    if (open > i) out.push({ kind: "text", value: text.slice(i, open), start: i, end: open });
    const close = text.indexOf("}}", open + 2);
    if (close === -1) { out.push({ kind: "expr", value: text.slice(open + 2), start: open, end: text.length, error: "Missing closing }}" }); break; }
    const inner = text.slice(open + 2, close);
    const v = validateExpression(inner);
    out.push({ kind: "expr", value: inner.trim(), start: open, end: close + 2, ...(v.ok ? {} : { error: v.error }) });
    i = close + 2;
  }
  return out;
}

export function expressionErrors(text: string): string[] {
  return tokenize(text).filter((s) => s.kind === "expr" && s.error).map((s) => `{{ ${s.value} }}: ${s.error}`);
}

/** If the caret sits inside an open `{{ …`, return what has been typed so far. */
export function activeExpressionAt(text: string, caret: number): { start: number; partial: string } | null {
  const before = text.slice(0, caret);
  const open = before.lastIndexOf("{{");
  if (open === -1) return null;
  const closeBetween = before.indexOf("}}", open);
  if (closeBetween !== -1) return null;
  return { start: open + 2, partial: before.slice(open + 2).trimStart() };
}

export interface Suggestion { label: string; insert: string; detail: string }
export function expressionSuggestions(partial: string, ctx: { nodeNames: string[]; fields?: string[] }): Suggestion[] {
  const all: Suggestion[] = [
    { label: "$json", insert: "$json.", detail: "Output of the previous step" },
    ...(ctx.fields ?? []).map((f) => ({ label: `$json.${f}`, insert: `$json.${f}`, detail: "Field from previous step" })),
    { label: "$trigger.body", insert: "$trigger.body.", detail: "Payload that started the run" },
    ...ctx.nodeNames.map((n) => ({ label: `$node["${n}"].json`, insert: `$node["${n}"].json.`, detail: "Output of a named step" })),
    { label: "$now", insert: "$now", detail: "Current time (Africa/Nairobi)" },
  ];
  const p = partial.trim().toLowerCase();
  return (p ? all.filter((s) => s.label.toLowerCase().startsWith(p) || s.label.toLowerCase().includes(p.replace(/^\$/, ""))) : all).slice(0, 8);
}
