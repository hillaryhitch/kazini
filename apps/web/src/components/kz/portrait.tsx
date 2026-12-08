"use client";
import { memo, useState } from "react";
import { cn } from "@/lib/utils";
import type { AgentCategoryT } from "@/lib/types";
import { initials } from "@/lib/format";

/**
 * Generative agent portrait: a 3×3 tile weave (kitenge-inspired) seeded by the agent's id.
 * Monochrome: each category owns a tone set of greys (tokens --pt1..--pt6 in globals.css, light and dark) and each agent's weave is unique.
 */
export const CATEGORY_PALETTES: Record<AgentCategoryT, { bg: string; c: [string, string, string]; label: string }> = {
  research: { bg: "var(--pt1-bg)", c: ["var(--pt1-1)", "var(--pt1-2)", "var(--pt1-3)"], label: "Research" },
  data: { bg: "var(--pt4-bg)", c: ["var(--pt4-1)", "var(--pt4-2)", "var(--pt4-3)"], label: "Data" },
  finance: { bg: "var(--pt3-bg)", c: ["var(--pt3-1)", "var(--pt3-2)", "var(--pt3-3)"], label: "Finance" },
  risk: { bg: "var(--pt6-bg)", c: ["var(--pt6-1)", "var(--pt6-2)", "var(--pt6-3)"], label: "Risk & fraud" },
  customer: { bg: "var(--pt5-bg)", c: ["var(--pt5-1)", "var(--pt5-2)", "var(--pt5-3)"], label: "Customer" },
  marketing: { bg: "var(--pt2-bg)", c: ["var(--pt2-1)", "var(--pt2-2)", "var(--pt2-3)"], label: "Marketing" },
  engineering: { bg: "var(--pt1-bg)", c: ["var(--pt1-1)", "var(--pt1-2)", "var(--pt1-3)"], label: "Engineering" },
  operations: { bg: "var(--pt3-bg)", c: ["var(--pt3-1)", "var(--pt3-2)", "var(--pt3-3)"], label: "Operations" },
  legal: { bg: "var(--pt4-bg)", c: ["var(--pt4-1)", "var(--pt4-2)", "var(--pt4-3)"], label: "Legal" },
  language: { bg: "var(--pt2-bg)", c: ["var(--pt2-1)", "var(--pt2-2)", "var(--pt2-3)"], label: "Language" },
  learning: { bg: "var(--pt5-bg)", c: ["var(--pt5-1)", "var(--pt5-2)", "var(--pt5-3)"], label: "Learning" },
  people: { bg: "var(--pt6-bg)", c: ["var(--pt6-1)", "var(--pt6-2)", "var(--pt6-3)"], label: "People" },
  network: { bg: "var(--pt2-bg)", c: ["var(--pt2-1)", "var(--pt2-2)", "var(--pt2-3)"], label: "Network" },
};

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 10007) / 10007; };
}

function Tile({ x, y, s, kind, rot, fill, bg }: { x: number; y: number; s: number; kind: number; rot: number; fill: string; bg: string }) {
  const t = `translate(${x} ${y}) rotate(${rot * 90} ${s / 2} ${s / 2})`;
  switch (kind) {
    case 0: return <g transform={t}><path d={`M0 0 H${s} V${s} A${s} ${s} 0 0 1 0 0 Z`} style={{ fill }} /></g>;
    case 1: return <g transform={t}><path d={`M0 0 L${s} 0 L0 ${s} Z`} fill={fill} /></g>;
    case 2: return <g transform={t}><rect width={s} height={s} fill={fill} /><circle cx={s / 2} cy={s / 2} r={s * 0.22} fill={bg} /></g>;
    case 3: return <g transform={t}><path d={`M0 ${s} A${s / 2} ${s / 2} 0 0 1 ${s} ${s} Z`} fill={fill} /></g>;
    case 4: return <g transform={t}><path d={`M${s / 2} 0 L${s} ${s / 2} L${s / 2} ${s} L0 ${s / 2} Z`} fill={fill} /></g>;
    default: return <g transform={t}><rect width={s} height={s / 2} fill={fill} /></g>;
  }
}

export const AgentPortrait = memo(function AgentPortrait({ seed, category, size = 40, className, name, ring }: {
  seed: string; category: AgentCategoryT; size?: number; className?: string; name?: string; ring?: boolean;
}) {
  const p = CATEGORY_PALETTES[category] ?? CATEGORY_PALETTES.research;
  const rnd = hash(seed + category);
  const tiles = [];
  const s = 12;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    const center = r === 1 && c === 1;
    const kind = center ? (rnd() > 0.5 ? 2 : 4) : Math.floor(rnd() * 6);
    tiles.push(<Tile key={`${r}${c}`} x={c * s} y={r * s} s={s} kind={kind} rot={Math.floor(rnd() * 4)} fill={p.c[center ? 2 : Math.floor(rnd() * 2)]!} bg={p.bg} />);
  }
  return (
    <span className={cn("relative inline-flex shrink-0 overflow-hidden", ring && "ring-2 ring-surface", className)} style={{ width: size, height: size, borderRadius: Math.max(6, size * 0.26) }} role="img" aria-label={name ? `${name} portrait` : "Agent portrait"}>
      <svg viewBox="0 0 36 36" width={size} height={size} aria-hidden>
        <rect width="36" height="36" fill={p.bg} />
        {tiles}
      </svg>
      <span className="pointer-events-none absolute inset-0 rounded-[inherit] shadow-[inset_0_0_0_1px_rgb(0_0_0/0.06)]" />
    </span>
  );
});

export function UserAvatar({ name, size = 28, className }: { name: string; size?: number; className?: string }) {
  // Monochrome: three grey steps chosen by name, always AA against their initials.
  const tone = ["bg-surface-3 text-fg", "bg-fg text-bg", "bg-surface-2 text-fg-muted ring-1 ring-inset ring-border-strong"][Math.floor(hash(name)() * 3)]!;
  return (
    <span aria-hidden className={cn("inline-flex shrink-0 items-center justify-center rounded-full font-medium", tone, className)}
      style={{ width: size, height: size, fontSize: size * 0.4 }}>
      {initials(name)}
    </span>
  );
}

/**
 * Connector logo: simple-icons slug from cdn.simpleicons.org (allowed by CSP), an emoji, or a
 * monogram tile tinted by category. Any failed image load falls back to the monogram.
 */
export function ConnectorMark({ name, category, size = 32, className, icon, iconType }: { name: string; category: string; size?: number; className?: string; icon?: string; iconType?: "simple-icons" | "emoji" }) {
  const [failed, setFailed] = useState(false);
  void category;
  const color = "var(--fg-muted)"; // monochrome: every tile is a neutral tint
  const tile = { width: size, height: size, borderRadius: size * 0.25, background: `color-mix(in srgb, ${color} 9%, var(--surface))`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 20%, transparent)` };
  if (icon && iconType === "simple-icons" && !failed && /^[a-z0-9]+$/.test(icon)) {
    return (
      <span aria-hidden className={cn("inline-flex shrink-0 items-center justify-center bg-surface", className)} style={{ ...tile, background: "var(--surface)", boxShadow: "inset 0 0 0 1px var(--border)" }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={`https://cdn.simpleicons.org/${icon}/0a0a0a`} alt="" width={size * 0.56} height={size * 0.56} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} className="dark:hidden" />
        {/* Brand marks are drawn in one ink colour: near-black on light, near-white on dark. */}
        <img src={`https://cdn.simpleicons.org/${icon}/fafafa`} alt="" width={size * 0.56} height={size * 0.56} loading="lazy" referrerPolicy="no-referrer" className="hidden dark:block" />
      </span>
    );
  }
  if (icon && iconType === "emoji") {
    return <span aria-hidden className={cn("inline-flex shrink-0 items-center justify-center", className)} style={{ ...tile, fontSize: size * 0.5 }}>{icon}</span>;
  }
  const letters = name.replace(/[^A-Za-z0-9 ]/g, "").split(" ").filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase() || "?";
  return (
    <span aria-hidden className={cn("inline-flex shrink-0 items-center justify-center font-semibold tracking-tight", className)}
      style={{ ...tile, fontSize: size * (letters.length > 1 ? 0.36 : 0.44), color }}>
      {letters}
    </span>
  );
}
