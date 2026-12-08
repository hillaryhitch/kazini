"use client";
import { useMemo, useState, type DragEvent } from "react";
import { Search } from "lucide-react";
import type { NodeType } from "@kazini/shared";
import { NODE_GROUP_ORDER, NODE_META } from "@/lib/nodes";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { ConnectorMark } from "@/components/kz/portrait";
import { useStudio } from "./context";

export interface PaletteItem { type: NodeType; name: string; config: Record<string, unknown>; search: string; group: string; icon: React.ReactNode; hint?: string }
const AgentIcon = NODE_META["ai.agent"].icon;
const DivisionIcon = NODE_META["ai.division"].icon;
export const DND_MIME = "application/x-kazini-node";

export function NodePalette({ onAdd, hasTrigger }: { onAdd: (item: PaletteItem) => void; hasTrigger: boolean }) {
  const { connectors, hires, divisions } = useStudio();
  const [q, setQ] = useState("");
  const items = useMemo<PaletteItem[]>(() => {
    const base = (Object.values(NODE_META)).filter((m) => m.type !== "connector.action").map((m) => ({ type: m.type, name: m.label, config: { ...m.defaults }, group: m.group, search: `${m.label} ${m.description} ${m.group}`, icon: <m.icon className="size-4" strokeWidth={1.75} />, hint: m.description }));
    // The generic HTTP connector is offered as the core "HTTP request" step already.
    const conns = connectors.filter((c) => c.key !== "http").map((c) => ({ type: "connector.action" as const, name: c.name, config: { connector: c.key, action: c.actions[0]?.key, input: {} }, group: "Connectors", search: `${c.name} ${c.category} ${c.actions.map((a) => a.name).join(" ")}`, icon: <ConnectorMark name={c.name} category={c.category} icon={c.icon} iconType={c.iconType} size={20} />, hint: `${c.actions.length} actions` }));
    const agents = hires.filter((h) => h.status === "active").map((h) => ({ type: "ai.agent" as const, name: h.displayName, config: { hireId: h.id, prompt: "" }, group: "AI", search: `${h.displayName} ${h.template.name} agent`, icon: <AgentIcon className="size-4" />, hint: h.template.name }));
    const divs = divisions.filter((d) => d.status !== "disbanded").map((d) => ({ type: "ai.division" as const, name: d.name, config: { divisionId: d.id, goal: "" }, group: "AI", search: `${d.name} division`, icon: <DivisionIcon className="size-4" />, hint: "Division" }));
    return [...base, ...conns, ...agents, ...divs];
  }, [connectors, hires, divisions]);
  const term = q.trim().toLowerCase();
  const filtered = items.filter((i) => !term || i.search.toLowerCase().includes(term));
  const onDragStart = (e: DragEvent, item: PaletteItem) => { e.dataTransfer.setData(DND_MIME, JSON.stringify({ type: item.type, name: item.name, config: item.config })); e.dataTransfer.effectAllowed = "move"; };

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-border p-3"><Input aria-label="Search steps" placeholder="Search steps and apps" leading={<Search />} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4 scrollbar-thin">
        {NODE_GROUP_ORDER.map((g) => {
          const list = filtered.filter((i) => i.group === g);
          if (!list.length) return null;
          return (
            <section key={g} aria-label={g}>
              <h3 className="sticky top-0 z-[1] bg-surface px-2 pt-3 pb-1 text-xs font-medium text-fg-subtle">{g}{g === "Connectors" && <span className="ml-1 text-fg-faint">{list.length}</span>}</h3>
              <ul>
                {list.map((i) => {
                  const disabled = i.type.startsWith("trigger.") && hasTrigger;
                  return (
                    <li key={i.group + i.name + i.type}>
                      <button type="button" draggable={!disabled} onDragStart={(e) => onDragStart(e, i)} onClick={() => onAdd(i)} disabled={disabled}
                        title={disabled ? "A workflow has one trigger. Delete the current one first." : `Add ${i.name}`}
                        className={cn("flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm text-fg hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40", !disabled && "cursor-grab active:cursor-grabbing")}>
                        <span className="flex size-6 shrink-0 items-center justify-center text-fg-subtle">{i.icon}</span>
                        <span className="min-w-0 flex-1"><span className="block truncate">{i.name}</span>{i.hint && <span className="block truncate text-2xs text-fg-subtle">{i.hint}</span>}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
        {!filtered.length && <p className="px-3 py-8 text-center text-sm text-fg-subtle">Nothing matches &ldquo;{q}&rdquo;.</p>}
      </div>
    </div>
  );
}
