"use client";
import { Command } from "cmdk";
import * as D from "@radix-ui/react-dialog";
import { useRouter } from "next/navigation";
import { useTheme } from "next-themes";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Moon, Plus, Search, Sun, UserPlus, Network, Workflow as WorkflowIcon } from "lucide-react";
import { api } from "@/lib/api";
import { qk, useHires } from "@/lib/queries";
import { NAV, NAV_PLATFORM, visibleNav } from "./sidebar";
import { checkPermission, useMaybeMe } from "@/lib/permissions";
import { AgentPortrait } from "@/components/kz/portrait";
import { Kbd } from "@/components/ui/misc";

export function useCommandPalette() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setOpen((o) => !o); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return { open, setOpen };
}

const item = "flex h-9 cursor-default select-none items-center gap-2.5 rounded-md px-2.5 text-sm text-fg data-[selected=true]:bg-surface-2 [&_svg]:size-4 [&_svg]:text-fg-subtle";
const group = "px-1.5 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-2.5 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:text-fg-subtle";

export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const router = useRouter();
  const { resolvedTheme, setTheme } = useTheme();
  const hires = useHires();
  const catalog = useQuery({ queryKey: qk.catalog(), queryFn: () => api.catalog.agents(), enabled: open, staleTime: 300_000 });
  const workflows = useQuery({ queryKey: qk.workflows, queryFn: api.workflows.list, enabled: open });
  const go = (href: string) => { onOpenChange(false); router.push(href); };
  const me = useMaybeMe();
  const may = (p: Parameters<typeof checkPermission>[1]) => checkPermission(me, p);

  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-40 bg-overlay backdrop-blur-[2px]" />
        <D.Content className="fixed left-1/2 top-[14vh] z-50 w-[calc(100vw-32px)] max-w-[600px] -translate-x-1/2 overflow-hidden rounded-xl border border-border bg-surface shadow-lg animate-fade-in">
          <D.Title className="sr-only">Command palette</D.Title>
          <D.Description className="sr-only">Search pages, people and actions</D.Description>
          <Command label="Command palette" loop>
            <div className="flex items-center gap-2.5 border-b border-border px-4">
              <Search className="size-4 text-fg-subtle" />
              <Command.Input autoFocus placeholder="Search agents, hires, workflows or jump to a page…" className="h-12 flex-1 bg-transparent text-md text-fg outline-none placeholder:text-fg-faint" />
              <Kbd>esc</Kbd>
            </div>
            <Command.List className="max-h-[56vh] overflow-y-auto pb-2 scrollbar-thin">
              <Command.Empty className="px-4 py-8 text-center text-sm text-fg-subtle">No matches. Try a skill like &ldquo;SQL&rdquo; or a name like &ldquo;Fraud Analyst&rdquo;.</Command.Empty>
              <Command.Group heading="Actions" className={group}>
                {may("hires.create") ? <Command.Item className={item} onSelect={() => go("/hire")}><UserPlus />Hire an agent</Command.Item>
                  : may("hires.request") ? <Command.Item className={item} onSelect={() => go("/hire")}><UserPlus />Request an agent</Command.Item> : null}
                {may("divisions.create") && <Command.Item className={item} onSelect={() => go("/divisions/new")}><Network />Start a division</Command.Item>}
                <Command.Item className={item} onSelect={() => go("/workflows?new=1")}><Plus />New workflow</Command.Item>
                <Command.Item className={item} onSelect={() => { setTheme(resolvedTheme === "dark" ? "light" : "dark"); onOpenChange(false); }}>{resolvedTheme === "dark" ? <Sun /> : <Moon />}Switch to {resolvedTheme === "dark" ? "light" : "dark"} theme</Command.Item>
              </Command.Group>
              <Command.Group heading="Go to" className={group}>
                {visibleNav([...NAV, ...NAV_PLATFORM], me).map((n) => <Command.Item key={n.href} className={item} value={`go ${n.label}`} onSelect={() => go(n.href)}><n.icon />{n.label}</Command.Item>)}
              </Command.Group>
              {!!hires.data?.length && (
                <Command.Group heading="Your team" className={group}>
                  {hires.data.filter((h) => h.status !== "released").map((h) => (
                    <Command.Item key={h.id} className={item} value={`hire ${h.displayName} ${h.template.name}`} onSelect={() => go(`/team/${h.id}`)}>
                      <AgentPortrait seed={h.id} category={h.template.category} size={20} />{h.displayName}<span className="text-fg-subtle">{h.template.name}</span>
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
              {!!catalog.data?.length && (
                <Command.Group heading="Talent catalogue" className={group}>
                  {catalog.data.map((t) => (
                    <Command.Item key={t.id} className={item} value={`agent ${t.name} ${t.skills.join(" ")}`} onSelect={() => go(`/hire/${t.id}`)}>
                      <AgentPortrait seed={t.id} category={t.category} size={20} />{t.name}<span className="truncate text-fg-subtle">{t.title}</span>
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
              {!!workflows.data?.length && (
                <Command.Group heading="Workflows" className={group}>
                  {workflows.data.map((w) => <Command.Item key={w.id} className={item} value={`workflow ${w.name}`} onSelect={() => go(`/workflows/${w.id}`)}><WorkflowIcon />{w.name}</Command.Item>)}
                </Command.Group>
              )}
            </Command.List>
          </Command>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
