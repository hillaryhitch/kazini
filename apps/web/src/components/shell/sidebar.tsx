"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Home, UserPlus, Users, Network, Workflow, ShieldCheck, Activity, Plug, Receipt, Settings, ChevronsUpDown, Check, Brain, Building2, Footprints, ClipboardList, Link2, Laptop } from "lucide-react";
import type { Permission } from "@kazini/shared";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { checkPermission, useMe } from "@/lib/permissions";
import { usePendingApprovals, usePendingHireRequests, useDevicePrompts, useProposals, qk } from "@/lib/queries";
import { useQuery } from "@tanstack/react-query";
import { kesCompact, hoursNum } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "@/components/ui/dropdown";
import { LogoMark } from "./logo";

interface NavItem { href: string; label: string; icon: typeof Home; badge?: "approvals" | "requests" | "devices"; perm?: Permission; hideIf?: Permission; altLabel?: { perm: Permission; label: string } }
export const NAV: NavItem[] = [
  { href: "/", label: "Home", icon: Home },
  { href: "/hire", label: "Find talent", icon: UserPlus, altLabel: { perm: "hires.create", label: "Hire talent" } },
  { href: "/team", label: "My team", icon: Users },
  { href: "/divisions", label: "Divisions", icon: Network },
  { href: "/workflows", label: "Workflows", icon: Workflow },
  { href: "/approvals", label: "Approvals", icon: ShieldCheck, badge: "approvals" },
  // Non-admins track their own hire requests; admins decide them in Approvals → Requests.
  { href: "/requests", label: "My requests", icon: ClipboardList, perm: "hires.request", hideIf: "hires.create", badge: "requests" },
  { href: "/runs", label: "Runs", icon: Activity },
];
export const NAV_PLATFORM: NavItem[] = [
  { href: "/memory", label: "Memory", icon: Brain },
  { href: "/trail", label: "Agent trail", icon: Footprints },
  { href: "/devices", label: "Devices", icon: Laptop, badge: "devices" },
  { href: "/connections", label: "Connections", icon: Link2 },
  { href: "/connectors", label: "Connectors", icon: Plug },
  { href: "/billing", label: "Billing", icon: Receipt, perm: "billing.view" },
  { href: "/settings", label: "Settings", icon: Settings },
];
/** Nav items this role sees (Billing is owner/admin only; hire requests for non-admins). */
export function visibleNav(items: NavItem[], me: Parameters<typeof checkPermission>[0]) {
  return items
    .filter((n) => (!n.perm || checkPermission(me, n.perm)) && (!n.hideIf || !checkPermission(me, n.hideIf)))
    .map((n) => (n.altLabel && checkPermission(me, n.altLabel.perm) ? { ...n, label: n.altLabel.label } : n));
}

function isActive(pathname: string, href: string) {
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(href + "/");
}

function OrgSwitcher() {
  const me = useMe();
  const qc = useQueryClient();
  const switchOrg = useMutation({
    mutationFn: api.auth.switchOrg,
    onSuccess: (m) => { qc.clear(); qc.setQueryData(["me"], m); toast.success(`Switched to ${m.org.name}`); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Menu>
      <MenuTrigger className="group flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-surface-2 focus-visible:bg-surface-2" aria-label="Switch organisation">
        <LogoMark size={26} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold text-fg">{me.org.name}</span>
          <span className="block truncate text-2xs text-fg-subtle">{me.org.kind === "internal" ? "Internal" : "Client"} · {cap(me.role)}</span>
        </span>
        <ChevronsUpDown className="size-3.5 text-fg-subtle" />
      </MenuTrigger>
      <MenuContent align="start" className="w-64">
        <MenuLabel>Organisations</MenuLabel>
        {me.memberships.map((m) => (
          <MenuItem key={m.orgId} icon={<Building2 />} onSelect={() => m.orgId !== me.org.id && switchOrg.mutate(m.orgId)}>
            <span className="flex items-center justify-between gap-2">
              <span className="truncate">{m.orgName}</span>
              <span className="flex items-center gap-1.5 text-2xs text-fg-subtle">{m.orgKind === "internal" ? "Internal" : "Client"}{m.orgId === me.org.id && <Check className="!size-3.5 !text-accent-text" />}</span>
            </span>
          </MenuItem>
        ))}
        {me.user.platformAdmin && (<><MenuSeparator /><MenuItem icon={<Building2 />} onSelect={() => toast("Tenant creation is available to platform admins in Settings.")}>Create client workspace</MenuItem></>)}
      </MenuContent>
    </Menu>
  );
}
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

function NavLink({ href, label, icon: Icon, badge, onNavigate }: { href: string; label: string; icon: typeof Home; badge?: number; onNavigate?: () => void }) {
  const pathname = usePathname();
  const active = isActive(pathname, href);
  return (
    <Link href={href} onClick={onNavigate} aria-current={active ? "page" : undefined}
      className={cn("group flex h-8 items-center gap-2.5 rounded-md px-2 text-sm font-medium text-fg-muted transition-colors hover:bg-surface-2 hover:text-fg", active && "bg-surface text-fg shadow-sm ring-1 ring-border")}>
      <Icon className={cn("size-4 text-fg-subtle group-hover:text-fg-muted", active && "text-accent-text group-hover:text-accent-text")} strokeWidth={1.75} />
      <span className="flex-1">{label}</span>
      {badge ? <span className="tnum flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-accent px-1 text-2xs font-semibold text-accent-fg">{badge}</span> : null}
    </Link>
  );
}

export function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const me = useMe();
  const pending = usePendingApprovals();
  const decides = checkPermission(me, "hires.create");
  const requests = usePendingHireRequests(checkPermission(me, "hires.request") || decides);
  const approvals = pending.data?.length ?? 0;
  const pendingRequests = requests.data?.length ?? 0;
  // Admins: pending hire requests count toward Approvals (they decide them there).
  const prompts = useDevicePrompts();
  const proposals = useProposals();
  const devices = (prompts.data?.length ?? 0) + (proposals.data ?? []).filter((x) => x.status === "pending").length;
  const badges = { approvals: approvals + (decides ? pendingRequests : 0), requests: pendingRequests, devices };
  return (
    <nav aria-label="Main" className="flex h-full flex-col gap-4 px-3 py-3">
      <OrgSwitcher />
      <div className="flex flex-col gap-0.5">
        {visibleNav(NAV, me).map((n) => <NavLink key={n.href} href={n.href} label={n.label} icon={n.icon} badge={n.badge ? badges[n.badge] : undefined} onNavigate={onNavigate} />)}
      </div>
      <div className="flex flex-col gap-0.5">
        <p className="px-2 pb-1 text-xs font-medium text-fg-subtle">Workspace</p>
        {visibleNav(NAV_PLATFORM, me).map((n) => <NavLink key={n.href} href={n.href} label={n.label} icon={n.icon} badge={n.badge ? badges[n.badge] : undefined} onNavigate={onNavigate} />)}
      </div>
      <MonthCard onNavigate={onNavigate} />
    </nav>
  );
}

function MonthCard({ onNavigate }: { onNavigate?: () => void }) {
  const me = useMe();
  const { data } = useQuery({ queryKey: qk.dashboard, queryFn: api.dashboard });
  const month = new Date().toLocaleDateString("en-GB", { month: "long" });
  if (!checkPermission(me, "benefits.view")) {
    return (
      <Link href="/runs" onClick={onNavigate} className="mt-auto block rounded-lg border border-border bg-surface p-3 shadow-xs transition-colors hover:border-border-strong">
        <p className="text-xs text-fg-subtle">Your last 30 days</p>
        {data ? (
          <div className="mt-1 flex items-baseline justify-between gap-2">
            <span className="tnum text-md font-semibold text-fg">{hoursNum(data.usage.myAgentHours30d)} h</span>
            <span className="tnum text-xs text-fg-subtle">{data.usage.myRuns30d} runs</span>
          </div>
        ) : <div className="skeleton mt-2 h-5 w-24" />}
      </Link>
    );
  }
  return (
    <Link href="/billing" onClick={onNavigate} className="mt-auto block rounded-lg border border-border bg-surface p-3 shadow-xs transition-colors hover:border-border-strong">
      <p className="text-xs text-fg-subtle">{month} so far</p>
      {data ? (
        <div className="mt-1 flex items-baseline justify-between gap-2">
          <span className="tnum text-md font-semibold text-fg">{kesCompact(data.spendKesThisMonth)}</span>
          <span className="tnum text-xs text-fg-subtle">{hoursNum(data.hoursThisMonth)} agent-hours</span>
        </div>
      ) : <div className="skeleton mt-2 h-5 w-24" />}
    </Link>
  );
}
