"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTheme } from "next-themes";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, LogOut, Menu as MenuIcon, Monitor, Moon, Search, Settings, Sun, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useMe } from "@/lib/permissions";
import { qk, usePendingApprovals } from "@/lib/queries";
import { relTime } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Kbd, Popover, PopoverContent, PopoverTrigger, Tooltip } from "@/components/ui/misc";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "@/components/ui/dropdown";
import { UserAvatar } from "@/components/kz/portrait";
import { ActorAvatar } from "@/components/kz/hire-portrait";

function ThemeToggle() {
  const { theme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const next = theme === "light" ? "dark" : theme === "dark" ? "system" : "light";
  const Icon = !mounted ? Monitor : theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  return (
    <Tooltip content={`Theme: ${mounted ? theme : "system"}`}>
      <Button variant="ghost" size="icon" aria-label={`Switch theme to ${next}`} onClick={() => setTheme(next)}><Icon /></Button>
    </Tooltip>
  );
}

function Notifications() {
  const approvals = usePendingApprovals();
  const dash = useQuery({ queryKey: qk.dashboard, queryFn: api.dashboard });
  const pending = approvals.data ?? [];
  const recent = (dash.data?.activity ?? []).slice(0, 4);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={`Notifications${pending.length ? `, ${pending.length} need you` : ""}`} className="relative">
          <Bell />
          {pending.length > 0 && <span className="absolute right-1.5 top-1.5 size-2 rounded-full border-2 border-bg bg-accent" aria-hidden />}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[360px] p-0">
        <div className="flex items-center justify-between border-b border-border px-3.5 py-2.5">
          <p className="text-sm font-semibold">Notifications</p>
          <Link href="/approvals" className="text-xs text-accent-text hover:underline">Open approvals</Link>
        </div>
        <div className="max-h-96 overflow-y-auto p-1 scrollbar-thin">
          {pending.slice(0, 4).map((a) => (
            <Link key={a.id} href={`/approvals?id=${a.id}`} className="flex gap-3 rounded-md p-2.5 hover:bg-surface-2">
              <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-warning-soft text-warning"><ShieldCheck className="size-4" /></span>
              <span className="min-w-0 text-sm">
                <span className="block text-fg"><b className="font-medium">{a.requestedBy?.displayName ?? a.context.refName}</b> wants to {a.actionName.toLowerCase()} in {a.connectorName}</span>
                <span className="text-xs text-fg-subtle">{relTime(a.createdAt)}</span>
              </span>
            </Link>
          ))}
          {recent.map((a) => (
            <div key={a.id} className="flex gap-3 rounded-md p-2.5">
              <ActorAvatar actor={a.actor} size={28} />
              <span className="min-w-0 text-sm"><span className="block text-fg-muted">{a.actor.kind === "system" ? a.summary : <><b className="font-medium text-fg">{a.actor.name}</b> {a.summary.charAt(0).toLowerCase() + a.summary.slice(1)}</>}</span><span className="text-xs text-fg-subtle">{relTime(a.at)}</span></span>
            </div>
          ))}
          {!pending.length && !recent.length && <p className="px-3 py-8 text-center text-sm text-fg-subtle">You&apos;re all caught up.</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function UserMenu() {
  const me = useMe();
  const qc = useQueryClient();
  const router = useRouter();
  const logout = useMutation({ mutationFn: api.auth.logout, onSettled: () => { qc.clear(); router.replace("/login"); } });
  return (
    <Menu>
      <MenuTrigger className="rounded-full focus-visible:outline-2" aria-label="Account menu"><UserAvatar name={me.user.name} size={28} /></MenuTrigger>
      <MenuContent className="w-60">
        <div className="px-2 py-1.5">
          <p className="text-sm font-medium text-fg">{me.user.name}</p>
          <p className="truncate text-xs text-fg-subtle">{me.user.email}</p>
        </div>
        <MenuSeparator />
        <MenuLabel>{me.org.name} · {me.role}</MenuLabel>
        <MenuItem icon={<Settings />} onSelect={() => router.push("/settings")}>Settings</MenuItem>
        <MenuSeparator />
        <MenuItem icon={<LogOut />} onSelect={() => logout.mutate()}>Sign out</MenuItem>
      </MenuContent>
    </Menu>
  );
}

export function Topbar({ onOpenPalette, onOpenNav }: { onOpenPalette: () => void; onOpenNav: () => void }) {
  return (
    <header className="sticky top-0 z-30 flex h-[52px] items-center gap-2 border-b border-border bg-bg/85 px-3 backdrop-blur-md sm:px-4">
      <Button variant="ghost" size="icon" className="lg:hidden" aria-label="Open navigation" onClick={onOpenNav}><MenuIcon /></Button>
      <button type="button" onClick={onOpenPalette}
        className="flex h-8 w-full max-w-[420px] items-center gap-2 rounded-md border border-border bg-surface px-2.5 text-sm text-fg-subtle shadow-xs transition-colors hover:border-border-strong">
        <Search className="size-4" />
        <span className="flex-1 truncate text-left">Search or jump to…</span>
        <span className="hidden items-center gap-0.5 sm:flex"><Kbd>⌘</Kbd><Kbd>K</Kbd></span>
      </button>
      <div className="ml-auto flex items-center gap-1">
        <Notifications />
        <ThemeToggle />
        <div className="ml-1"><UserMenu /></div>
      </div>
    </header>
  );
}
