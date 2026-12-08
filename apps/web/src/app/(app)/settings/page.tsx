"use client";
import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2, ChevronRight, Copy, KeyRound, Mail, Plus, ScrollText, ShieldCheck, Terminal, Trash2, UserPlus, Users } from "lucide-react";
import { toast } from "sonner";
import type { Role } from "@kazini/shared";
import { api } from "@/lib/api";
import { qk, useConnectors, useCredentials } from "@/lib/queries";
import { assignableRoles, canManageMember, useCan, useMe } from "@/lib/permissions";
import { dateShort, dateTime } from "@/lib/format";
import type { AuditLog, InvitationResult, Member } from "@/lib/types";
import { Page, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader } from "@/components/ui/card";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { AllKeysTab, GatewayPolicyTab } from "@/components/kz/gateway-admin";
import { AgentSettingsTab } from "@/components/kz/agent-settings";
import { Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { UserAvatar } from "@/components/kz/portrait";
import { AddCredentialDialog, CredentialsTable } from "@/components/kz/credential-form";
import { cn } from "@/lib/utils";
import { SsoSettings } from "@/components/kz/sso-settings";

const ROLE_INFO: Record<Role, string> = {
  owner: "Everything, including billing and deleting the workspace",
  admin: "Hire agents and divisions, billing and savings, members, credentials, policies and audit",
  manager: "Manage hires, publish workflows, decide approvals, request agents (no billing)",
  member: "Assign work, request agents, run divisions, edit and run workflows",
  viewer: "Read only",
};
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
const roleOptions = (roles: Role[]) => roles.map((r) => ({ value: r, label: cap(r), hint: ROLE_INFO[r] }));

// ---------------------------------------------------------------- organisation
function OrgTab() {
  const me = useMe();
  const qc = useQueryClient();
  const canManage = useCan("org.manage");
  const money = useCan("benefits.view");
  const org = useQuery({ queryKey: ["org"], queryFn: api.orgs.current });
  const o = org.data ?? me.org;
  const [name, setName] = useState<string | null>(null);
  const [markup, setMarkup] = useState<string | null>(null);
  const nameV = name ?? o.name;
  const markupV = markup ?? String(o.markupPct);
  const canMarkup = me.user.platformAdmin && o.kind === "external";
  const nameErr = nameV.trim().length < 2 ? "At least 2 characters" : undefined;
  const markupErr = canMarkup && !(Number(markupV) >= 0 && Number(markupV) <= 500) ? "Between 0 and 500%" : undefined;
  const dirty = nameV.trim() !== o.name || (canMarkup && Number(markupV) !== o.markupPct);
  const save = useMutation({
    mutationFn: () => api.orgs.update({ name: nameV.trim(), ...(canMarkup ? { markupPct: Number(markupV) } : {}) }),
    onSuccess: () => { toast.success("Organisation saved"); setName(null); setMarkup(null); void qc.invalidateQueries({ queryKey: ["org"] }); void qc.invalidateQueries({ queryKey: qk.me }); },
    onError: (e: Error) => toast.error("Couldn't save", { description: e.message }),
  });
  return (
    <Card className="max-w-3xl">
      <CardHeader title="Organisation" description={canManage ? "How this workspace appears to everyone in it." : "Only owners and admins can change these settings."} />
      <form className="space-y-5 border-t border-border px-4 py-5" onSubmit={(e) => { e.preventDefault(); if (dirty && !nameErr && !markupErr) save.mutate(); }}>
        <Field label="Name" error={nameErr}><Input value={nameV} disabled={!canManage} onChange={(e) => setName(e.target.value)} maxLength={120} /></Field>
        <div className="grid gap-5 sm:grid-cols-2">
          <div>
            <p className="text-sm font-medium text-fg">Kind</p>
            <p className="mt-1.5 flex items-center gap-2 text-sm text-fg-muted"><Building2 className="size-4 text-fg-subtle" />{o.kind === "internal" ? "Internal workspace" : "Client workspace"}</p>
            {money && <p className="mt-1 text-xs text-fg-subtle">{o.kind === "internal" ? "Your own company. Billed at cost, no markup." : "An external client. Charges include the service markup."}</p>}
          </div>
          {!money ? null : o.kind === "external" ? (
            <Field label="Service markup" error={markupErr} help={canMarkup ? "Added to every agent-hour charged to this client." : "Set by the platform operator."}>
              <Input type="number" min={0} max={500} step={0.5} className="tnum" disabled={!canMarkup} value={markupV} onChange={(e) => setMarkup(e.target.value)} trailing={<span className="text-xs">%</span>} />
            </Field>
          ) : (
            <div><p className="text-sm font-medium text-fg">Service markup</p><p className="tnum mt-1.5 text-sm text-fg-muted">0%</p><p className="mt-1 text-xs text-fg-subtle">Internal workspaces pay agent rates as listed.</p></div>
          )}
        </div>
        <dl className="grid gap-5 text-sm sm:grid-cols-2">
          <div><dt className="text-xs text-fg-subtle">Workspace address</dt><dd className="mt-0.5 font-mono text-[12.5px] text-fg-muted">{o.slug}</dd></div>
          <div><dt className="text-xs text-fg-subtle">Currency</dt><dd className="mt-0.5 text-fg-muted">Kenyan shilling (KES)</dd></div>
        </dl>
        {canManage && <div className="flex justify-end gap-2 border-t border-border pt-4">
          <Button type="button" disabled={!dirty} onClick={() => { setName(null); setMarkup(null); }}>Discard</Button>
          <Button type="submit" variant="primary" disabled={!dirty || !!nameErr || !!markupErr} loading={save.isPending}>Save changes</Button>
        </div>}
      </form>
    </Card>
  );
}

// ---------------------------------------------------------------- members
function InviteDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const me = useMe();
  const qc = useQueryClient();
  const roles = assignableRoles(me.role);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [touched, setTouched] = useState(false);
  const [result, setResult] = useState<InvitationResult | null>(null);
  const emailErr = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ? undefined : "Enter an email address";
  const invite = useMutation({
    mutationFn: () => api.members.invite(email.trim().toLowerCase(), role),
    onSuccess: (r) => { setResult(r); void qc.invalidateQueries({ queryKey: qk.members }); },
    onError: (e: Error) => toast.error("Couldn't invite", { description: e.message }),
  });
  const close = (o: boolean) => { onOpenChange(o); if (!o) { setResult(null); setEmail(""); setRole("member"); setTouched(false); } };
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent title={result ? "Share the invitation link" : "Invite someone"} description={result ? `Send this link to ${result.email}. It works once and expires ${dateShort(result.expiresAt)}.` : "They join as the role you choose. You can't invite above your own role."}
        footer={result ? <Button variant="primary" onClick={() => close(false)}>Done</Button> : <><Button onClick={() => close(false)}>Cancel</Button><Button variant="primary" loading={invite.isPending} onClick={() => { setTouched(true); if (!emailErr) invite.mutate(); }}><Mail />Create invitation</Button></>}>
        {result ? (
          result.acceptUrl ? (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-surface-2 px-2 py-1.5 font-mono text-[11.5px] text-fg-muted">{result.acceptUrl}</code>
                <Button size="icon-sm" aria-label="Copy invitation link" onClick={() => { void navigator.clipboard?.writeText(result.acceptUrl!); toast.success("Invitation link copied"); }}><Copy /></Button>
              </div>
              <p className="text-xs text-fg-subtle">Kazini doesn&apos;t email invitations yet, and the link is shown only now. If it&apos;s lost, invite them again.</p>
            </div>
          ) : <p className="text-sm text-fg-muted">Invitation created for {result.email}.</p>
        ) : (
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); setTouched(true); if (!emailErr) invite.mutate(); }}>
            <Field label="Email" error={touched ? emailErr : undefined}><Input type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.co.ke" /></Field>
            <Field label="Role" help={ROLE_INFO[role]}><Select value={role} onValueChange={(v) => setRole(v as Role)} options={roleOptions(roles)} /></Field>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function MembersTab() {
  const me = useMe();
  const qc = useQueryClient();
  const canManage = useCan("members.manage");
  const members = useQuery({ queryKey: qk.members, queryFn: api.members.list });
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState<Member | null>(null);
  const list = members.data ?? [];
  const ownerCount = list.filter((m) => m.role === "owner" && m.status !== "invited").length;
  const update = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: Role }) => api.members.update(userId, role),
    onSuccess: (_r, v) => { toast.success(`Role changed to ${v.role}`); void qc.invalidateQueries({ queryKey: qk.members }); if (v.userId === me.user.id) void qc.invalidateQueries({ queryKey: qk.me }); },
    onError: (e: Error) => toast.error("Couldn't change the role", { description: e.message }),
  });
  const remove = useMutation({
    mutationFn: (userId: string) => api.members.remove(userId),
    onSuccess: () => { toast.success(`${removing?.name} was removed`, { description: "Their sessions in this workspace end now. History is kept for audit." }); setRemoving(null); void qc.invalidateQueries({ queryKey: qk.members }); },
    onError: (e: Error) => toast.error("Couldn't remove", { description: e.message }),
  });
  return (
    <Card>
      <CardHeader title="Members & roles" description="Roles are ranked owner, admin, manager, member, viewer. You can only manage people at or below your own role."
        actions={canManage ? <Button variant="primary" size="sm" onClick={() => setInviting(true)}><UserPlus />Invite</Button> : undefined} />
      {members.error ? <ErrorState error={members.error} onRetry={() => members.refetch()} /> : members.isLoading ? <div className="space-y-2 px-4 pb-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-11" />)}</div> : (
        <div className="overflow-x-auto border-t border-border">
          <table className="w-full min-w-[720px] text-sm">
            <thead><tr className="border-b border-border text-left text-xs text-fg-subtle"><th className="px-4 py-2.5 font-medium">Person</th><th className="w-[220px] px-3 py-2.5 font-medium">Role</th><th className="px-3 py-2.5 font-medium">Joined</th><th className="w-12 px-4 py-2.5" /></tr></thead>
            <tbody className="divide-y divide-border-subtle">
              {list.map((m) => {
                const invited = m.status === "invited";
                const self = m.userId === me.user.id;
                const manageable = !invited && canManageMember(me, m.role, { ownerCount });
                return (
                  <tr key={m.userId}>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-3">
                        <UserAvatar name={m.name} size={30} />
                        <span className="min-w-0"><span className="block truncate font-medium text-fg">{invited ? m.email : m.name}{self && <span className="font-normal text-fg-subtle"> (you)</span>}</span><span className="block truncate text-xs text-fg-subtle">{invited ? "Invitation pending" : m.email}</span></span>
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      {manageable ? (
                        <Select size="sm" aria-label={`Role for ${m.name}`} value={m.role} disabled={update.isPending} onValueChange={(v) => v !== m.role && update.mutate({ userId: m.userId, role: v as Role })} options={roleOptions(assignableRoles(me.role))} />
                      ) : <span className="flex items-center gap-2"><Badge tone={m.role === "owner" ? "accent" : "neutral"}>{cap(m.role)}</Badge>{m.status === "disabled" && <Badge tone="danger">Disabled</Badge>}</span>}
                    </td>
                    <td className="px-3 py-2.5 text-fg-muted">{invited ? <span>Expires {dateShort(m.expiresAt ?? m.joinedAt)}</span> : dateShort(m.joinedAt)}</td>
                    <td className="px-4 py-2.5 text-right">{manageable && !self && <Button variant="ghost" size="icon-sm" aria-label={`Remove ${m.name}`} onClick={() => setRemoving(m)}><Trash2 /></Button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {canManage && ownerCount <= 1 && <p className="border-t border-border px-4 py-2.5 text-xs text-fg-subtle">A workspace always keeps at least one owner, so the last owner can&apos;t be demoted or removed.</p>}
      <InviteDialog open={inviting} onOpenChange={setInviting} />
      <Dialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <DialogContent size="sm" title={`Remove ${removing?.name}?`} description="They lose access to this workspace immediately. Their hires, runs and audit history stay."
          footer={<><Button onClick={() => setRemoving(null)}>Keep them</Button><Button variant="danger" loading={remove.isPending} onClick={() => removing && remove.mutate(removing.userId)}>Remove member</Button></>} />
      </Dialog>
    </Card>
  );
}

// ---------------------------------------------------------------- SSO
function SsoTab() {
  return <SsoSettings />;
}

// ---------------------------------------------------------------- credentials
function CredentialsTab() {
  const connectors = useConnectors();
  const credentials = useCredentials();
  const canManage = useCan("credentials.manage");
  const [adding, setAdding] = useState(false);
  return (
    <Card className="overflow-hidden">
      <CardHeader title="Credentials" description="API keys and tokens agents and workflows use. Encrypted at rest; only a hint is ever shown."
        actions={canManage ? <Button variant="primary" size="sm" disabled={!connectors.data} onClick={() => setAdding(true)}><Plus />Add credential</Button> : undefined} />
      <div className="border-t border-border">
        {credentials.error ? <ErrorState error={credentials.error} onRetry={() => credentials.refetch()} /> : credentials.isLoading || connectors.isLoading ? <div className="p-4"><Skeleton className="h-32" /></div> : <CredentialsTable creds={credentials.data ?? []} connectors={connectors.data ?? []} />}
      </div>
      {adding && connectors.data && <AddCredentialDialog connectors={connectors.data} onClose={() => setAdding(false)} />}
    </Card>
  );
}

// ---------------------------------------------------------------- audit
const ACTION_LABEL = (a: string) => a.replace(/[._]/g, " ").replace(/^\w/, (c) => c.toUpperCase());
function AuditRow({ a }: { a: AuditLog }) {
  const [open, setOpen] = useState(false);
  const failed = a.action.endsWith("_failed");
  return (
    <>
      <tr className="hover:bg-surface-2/60">
        <td className="whitespace-nowrap px-4 py-2 text-fg-muted"><time dateTime={a.at} title={dateTime(a.at)} className="tnum">{dateTime(a.at)}</time></td>
        <td className="px-3 py-2"><span className="flex items-center gap-2">{a.actorUserId ? <UserAvatar name={a.actorName} size={22} /> : null}<span className="truncate text-fg">{a.actorName}</span></span></td>
        <td className="px-3 py-2"><span className={cn("font-medium", failed ? "text-danger" : "text-fg")}>{ACTION_LABEL(a.action)}</span><code className="ml-2 font-mono text-[11px] text-fg-subtle">{a.action}</code></td>
        <td className="px-3 py-2 text-fg-muted">{a.targetType || "–"}{a.targetId && <code className="ml-1.5 font-mono text-[11px] text-fg-subtle">{a.targetId.slice(0, 8)}</code>}</td>
        <td className="tnum px-3 py-2 text-fg-subtle">{a.ip ?? "–"}</td>
        <td className="px-4 py-2 text-right">{Object.keys(a.data).length > 0 && <Button variant="ghost" size="icon-sm" aria-expanded={open} aria-label="Show details" onClick={() => setOpen((o) => !o)}><ChevronRight className={cn("transition-transform", open && "rotate-90")} /></Button>}</td>
      </tr>
      {open && <tr><td colSpan={6} className="bg-surface-2/40 px-4 py-2"><pre className="max-h-48 overflow-auto font-mono text-[11.5px] leading-[18px] text-fg-muted scrollbar-thin">{JSON.stringify(a.data, null, 2)}</pre></td></tr>}
    </>
  );
}
function AuditTab() {
  const members = useQuery({ queryKey: qk.members, queryFn: api.members.list });
  const today = new Date().toISOString().slice(0, 10);
  const [from, setFrom] = useState(new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10));
  const [to, setTo] = useState(today);
  const [actor, setActor] = useState("all");
  const [action, setAction] = useState("");
  const rangeErr = from > to ? "Start must be before end" : undefined;
  const f = { from: new Date(from + "T00:00:00").toISOString(), to: new Date(new Date(to + "T00:00:00").getTime() + 864e5).toISOString(), actor: actor === "all" ? undefined : actor, action: action.trim() || undefined };
  const audit = useInfiniteQuery({
    queryKey: qk.audit(f), initialPageParam: undefined as string | undefined, enabled: !rangeErr,
    queryFn: ({ pageParam }) => api.audit.list({ ...f, cursor: pageParam }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = audit.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Card className="overflow-hidden">
      <CardHeader title="Audit log" description="Every change anyone made in this workspace, append-only. Agent behaviour is recorded separately in the Agent trail." />
      <div className="flex flex-col gap-2 border-t border-border px-4 py-3 md:flex-row md:items-end">
        <Field label="From" error={rangeErr}><Input type="date" max={to} value={from} onChange={(e) => setFrom(e.target.value)} className="tnum" /></Field>
        <Field label="To"><Input type="date" max={today} value={to} onChange={(e) => setTo(e.target.value)} className="tnum" /></Field>
        <Field label="Person" className="md:w-56"><Select value={actor} onValueChange={setActor} options={[{ value: "all", label: "Anyone" }, ...(members.data ?? []).filter((m) => m.status !== "invited").map((m) => ({ value: m.userId, label: m.name }))]} /></Field>
        <Field label="Action" className="md:w-56" help={undefined}><Input value={action} onChange={(e) => setAction(e.target.value)} placeholder="e.g. hires.create" spellCheck={false} /></Field>
      </div>
      <div className="border-t border-border">
        {audit.error ? <ErrorState error={audit.error} onRetry={() => audit.refetch()} /> : audit.isLoading ? <div className="space-y-2 p-4">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-8" />)}</div> : rows.length === 0 ? (
          <EmptyState compact icon={<ScrollText />} title="No entries match" description="Widen the dates or clear the filters." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[880px] text-sm">
              <thead><tr className="border-b border-border text-left text-xs text-fg-subtle"><th className="px-4 py-2.5 font-medium">When</th><th className="px-3 py-2.5 font-medium">Who</th><th className="px-3 py-2.5 font-medium">What</th><th className="px-3 py-2.5 font-medium">On</th><th className="px-3 py-2.5 font-medium">IP</th><th className="w-12 px-4 py-2.5" /></tr></thead>
              <tbody className="divide-y divide-border-subtle">{rows.map((a) => <AuditRow key={a.id} a={a} />)}</tbody>
            </table>
          </div>
        )}
        {audit.hasNextPage && <div className="flex justify-center border-t border-border p-3"><Button size="sm" loading={audit.isFetchingNextPage} onClick={() => audit.fetchNextPage()}>Load older entries</Button></div>}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- page
function Settings() {
  const params = useSearchParams();
  const router = useRouter();
  const canAudit = useCan("audit.view");
  const isAdmin = useCan("hires.create");
  const canManageOrg = useCan("org.manage");
  const tabs = [
    { value: "organisation", label: "Organisation", icon: Building2 },
    { value: "members", label: "Members & roles", icon: Users },
    { value: "sso", label: "Single sign-on", icon: ShieldCheck },
    { value: "credentials", label: "Credentials", icon: KeyRound },
    ...(isAdmin ? [{ value: "api-keys", label: "All API keys", icon: KeyRound }, { value: "gateway", label: "Gateway policy", icon: ShieldCheck }] : []),
    ...(canManageOrg ? [{ value: "agents", label: "Agent settings", icon: Terminal }] : []),
    ...(canAudit ? [{ value: "audit", label: "Audit log", icon: ScrollText }] : []),
  ];
  const tab = tabs.some((t) => t.value === params.get("tab")) ? params.get("tab")! : "organisation";
  return (
    <Page>
      <PageHeader title="Settings" description="Your workspace, who's in it, how they sign in, and what happened." />
      <Tabs value={tab} onValueChange={(v) => router.replace(`/settings?tab=${v}`, { scroll: false })}>
        <TabsList className="mb-6 overflow-x-auto">{tabs.map((t) => <TabsTrigger key={t.value} value={t.value}><t.icon />{t.label}</TabsTrigger>)}</TabsList>
        <TabsContent value="organisation"><OrgTab /></TabsContent>
        <TabsContent value="members"><MembersTab /></TabsContent>
        <TabsContent value="sso"><SsoTab /></TabsContent>
        <TabsContent value="credentials"><CredentialsTab /></TabsContent>
        {isAdmin && <TabsContent value="api-keys"><AllKeysTab /></TabsContent>}
        {isAdmin && <TabsContent value="gateway"><GatewayPolicyTab /></TabsContent>}
        {canManageOrg && <TabsContent value="agents"><AgentSettingsTab /></TabsContent>}
        {canAudit && <TabsContent value="audit"><AuditTab /></TabsContent>}
      </Tabs>
    </Page>
  );
}
export default function SettingsPage() {
  return <Suspense><Settings /></Suspense>;
}
