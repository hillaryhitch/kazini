const kesFmt = new Intl.NumberFormat("en-KE", { maximumFractionDigits: 0 });
const kesFmt2 = new Intl.NumberFormat("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const numFmt = new Intl.NumberFormat("en-KE");

/** "KES 12,400" */
export function kes(n: number | null | undefined, opts: { decimals?: boolean; unit?: boolean } = {}) {
  const v = n ?? 0;
  const s = opts.decimals ? kesFmt2.format(v) : kesFmt.format(Math.round(v));
  return opts.unit === false ? s : `KES ${s}`;
}
/** Compact money: KES 1.2M, KES 48k */
export function kesCompact(n: number) {
  const a = Math.abs(n);
  if (a >= 1e9) return `KES ${(n / 1e9).toFixed(1).replace(/\.0$/, "")}bn`;
  if (a >= 1e6) return `KES ${(n / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
  if (a >= 1e4) return `KES ${Math.round(n / 1e3)}k`;
  return kes(n);
}
export function num(n: number) { return numFmt.format(n); }
export function compact(n: number) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.round(n));
}
export function usd(n: number) { return `$${n < 1 ? n.toFixed(4) : n.toFixed(2)}`; }
export function hours(seconds: number) {
  const h = seconds / 3600;
  if (h < 1) return `${Math.max(1, Math.round(seconds / 60))} min`;
  return `${h.toFixed(h < 10 ? 1 : 0)} h`;
}
export function hoursNum(h: number) { return h < 10 ? h.toFixed(1) : Math.round(h).toString(); }
export function duration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${Math.round(s % 60)}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
export function relTime(iso: string | null | undefined, now = Date.now()) {
  if (!iso) return "never";
  const diff = (now - Date.parse(iso)) / 1000;
  const fut = diff < 0;
  const d = Math.abs(diff);
  let s: string;
  if (d < 45) return fut ? "in a moment" : "just now";
  if (d < 3600) s = `${Math.round(d / 60)}m`;
  else if (d < 86400) s = `${Math.round(d / 3600)}h`;
  else if (d < 86400 * 30) s = `${Math.round(d / 86400)}d`;
  else return dateShort(iso);
  return fut ? `in ${s}` : `${s} ago`;
}
export function dateShort(iso: string) {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: new Date(iso).getFullYear() !== new Date().getFullYear() ? "numeric" : undefined });
}
export function dateTime(iso: string) {
  return new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
export function timeOnly(iso: string) {
  return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
export function pct(n: number, digits = 0) { return `${(n * 100).toFixed(digits)}%`; }
export function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]!.toUpperCase()).join("");
}
export function pluralize(n: number, one: string, many = one + "s") { return `${num(n)} ${n === 1 ? one : many}`; }
