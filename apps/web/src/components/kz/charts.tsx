"use client";
import { useTheme } from "next-themes";
import { useEffect, useState } from "react";
import { Area, ComposedChart, CartesianGrid, Line, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipProps } from "recharts";
import { kes, kesCompact } from "@/lib/format";

/** Read chart tokens from CSS so charts follow the theme (SVG attributes can't resolve var()). */
export function useChartTokens() {
  const { resolvedTheme } = useTheme();
  const [t, setT] = useState({ c1: "#0a0a0a", c2: "#8a8a8a", grid: "#ececec", text: "#5c5c5c", surface: "#ffffff" });
  useEffect(() => {
    const cs = getComputedStyle(document.documentElement);
    const v = (n: string) => cs.getPropertyValue(n).trim();
    setT({ c1: v("--chart-1"), c2: v("--chart-2"), grid: v("--chart-grid"), text: v("--fg-subtle"), surface: v("--surface") });
  }, [resolvedTheme]);
  return t;
}

export interface TwoSeriesPoint { date: string; a: number; b: number }
const dayLabel = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short" });

function ChartTooltip({ active, payload, label, names }: TooltipProps<number, string> & { names: [string, string] }) {
  if (!active || !payload?.length) return null;
  const a = payload.find((p) => p.dataKey === "a")?.value ?? 0;
  const b = payload.find((p) => p.dataKey === "b")?.value ?? 0;
  return (
    <div className="min-w-44 rounded-lg border border-border bg-surface px-3 py-2 text-xs shadow-lg">
      <p className="mb-1.5 font-medium text-fg">{dayLabel(String(label))}</p>
      <p className="flex items-center gap-2 text-fg-muted"><span className="h-0.5 w-3 rounded bg-[var(--chart-1)]" />{names[0]}<span className="tnum ml-auto font-medium text-fg">{kes(Number(a))}</span></p>
      <p className="mt-1 flex items-center gap-2 text-fg-muted"><span className="h-0.5 w-3 rounded bg-[var(--chart-2)]" />{names[1]}<span className="tnum ml-auto font-medium text-fg">{kes(Number(b))}</span></p>
    </div>
  );
}

/** Two-series trend on one KES axis: a (accent, filled) vs b (amber line). Legend + direct end labels. */
export function TwoSeriesChart({ data, names, height = 240, ariaLabel }: { data: TwoSeriesPoint[]; names: [string, string]; height?: number; ariaLabel: string }) {
  const t = useChartTokens();
  // When both series end close together, push the labels apart (a below, b above) so they don't overlap.
  const last = data[data.length - 1];
  const max = Math.max(1, ...data.map((d) => Math.max(d.a, d.b)));
  const nudge = last && Math.abs(last.a - last.b) / max < 0.1 ? 7 : 0;
  return (
    <figure aria-label={ariaLabel}>
      <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-fg-muted">
        <span className="flex items-center gap-1.5"><span className="h-0.5 w-3.5 rounded bg-[var(--chart-1)]" />{names[0]}</span>
        <span className="flex items-center gap-1.5"><span className="h-0.5 w-3.5 rounded bg-[var(--chart-2)]" />{names[1]}</span>
      </div>
      <div style={{ height }} className="relative">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={data} margin={{ top: 8, right: 64, left: 0, bottom: 0 }}>
            <defs>
              <linearGradient id="kzFillA" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={t.c1} stopOpacity={0.16} />
                <stop offset="100%" stopColor={t.c1} stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid vertical={false} stroke={t.grid} />
            <XAxis dataKey="date" tickFormatter={dayLabel} tick={{ fill: t.text, fontSize: 11 }} tickLine={false} axisLine={false} minTickGap={36} dy={6} />
            <YAxis tickFormatter={(v: number) => kesCompact(v).replace("KES ", "")} tick={{ fill: t.text, fontSize: 11 }} tickLine={false} axisLine={false} width={44} />
            <Tooltip content={<ChartTooltip names={names} />} cursor={{ stroke: t.text, strokeOpacity: 0.35, strokeDasharray: "3 3" }} />
            <Area type="monotone" dataKey="a" stroke={t.c1} strokeWidth={2} fill="url(#kzFillA)" dot={endLabel(data.length, t.text, names[0], "a", nudge)} activeDot={{ r: 4, strokeWidth: 2, stroke: t.surface }} isAnimationActive={false} />
            <Line type="monotone" dataKey="b" stroke={t.c2} strokeWidth={2} strokeDasharray="5 4" dot={endLabel(data.length, t.text, names[1], "b", nudge)} activeDot={{ r: 4, strokeWidth: 2, stroke: t.surface }} isAnimationActive={false} />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      <table className="sr-only">
        <caption>{ariaLabel}</caption>
        <thead><tr><th>Date</th><th>{names[0]}</th><th>{names[1]}</th></tr></thead>
        <tbody>{data.map((d) => <tr key={d.date}><td>{d.date}</td><td>{d.a}</td><td>{d.b}</td></tr>)}</tbody>
      </table>
    </figure>
  );
}

/** Direct label at the series end (value only; the legend names the series). */
function endLabel(n: number, color: string, _name: string, key: "a" | "b", nudge = 0) {
  function EndDot(props: { cx?: number; cy?: number; index?: number; payload?: TwoSeriesPoint }) {
    if (props.index !== n - 1 || props.cx == null || props.cy == null || !props.payload) return <g key={`d${props.index}`} />;
    return (
      <g key={`end-${key}`}>
        <circle cx={props.cx} cy={props.cy} r={3} fill={key === "a" ? "var(--chart-1)" : "var(--chart-2)"} />
        <text x={props.cx + 8} y={props.cy + 4 + (key === "a" ? nudge : -nudge)} fontSize={11} fill={color} style={{ fontVariantNumeric: "tabular-nums" }}>{kesCompact(props.payload[key])}</text>
      </g>
    );
  }
  return EndDot;
}
