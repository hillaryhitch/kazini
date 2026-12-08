"use client";
import Link from "next/link";
import { AlertPrefs } from "@/components/kz/alerts";
import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import QRCode from "qrcode";
import { Laptop, Link2, Copy } from "lucide-react";
import { api } from "@/lib/api";
import { useCan } from "@/lib/permissions";
import { useDevice, useDeviceAdmin, useDevicePrompts, useDevices, useHires, useProposals } from "@/lib/queries";
import { dateTime, relTime } from "@/lib/format";
import type { DesktopPolicyT, DeviceT, PairingT } from "@/lib/types";
import { Page, PageHeader, Section } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Input, Field } from "@/components/ui/input";
import { Switch, Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { DeviceIcon, DeviceStatus, GrantsEditor, KillButtons, OfflineNotice, PermissionSwitches, PromptCard, ProposalRow } from "@/components/kz/desktop";

function PairingPanel() {
  const hires = useHires();
  const desk = (hires.data ?? []).filter((h) => h.template.name === "Desktop Assistant" && h.status !== "released");
  const [hireId, setHireId] = useState("");
  const [qr, setQr] = useState("");
  const mk = useMutation({ mutationFn: (id: string) => api.devices.pairing(id), onError: (e: Error) => toast.error(e.message) });
  const p: PairingT | undefined = mk.data;
  useEffect(() => { if (p) void QRCode.toDataURL(p.link, { margin: 1, width: 168, color: { dark: "#000000", light: "#ffffff" } }).then(setQr); }, [p]);
  useEffect(() => { if (!hireId && desk[0]) setHireId(desk[0].id); }, [desk, hireId]);
  if (hires.isLoading) return <Skeleton className="h-32" />;
  if (!desk.length) return <EmptyState icon={<Laptop />} title="Hire a Desktop Assistant first" description="It is the agent that works with your own computer. Once hired, you get a one-time link here to connect a computer." action={<Button asChild variant="primary"><Link href="/hire">Find talent</Link></Button>} />;
  return (
    <Card className="space-y-4 p-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Desktop Assistant"><select aria-label="Desktop Assistant" className="h-8 rounded-md border border-border bg-surface px-2 text-sm" value={hireId} onChange={(e) => setHireId(e.target.value)}>{desk.map((h) => <option key={h.id} value={h.id}>{h.displayName}</option>)}</select></Field>
        <Button variant="primary" loading={mk.isPending} disabled={!hireId} onClick={() => mk.mutate(hireId)}><Link2 />Create a pairing link</Button>
      </div>
      {p && (
        <div className="flex flex-wrap gap-5" data-testid="pairing-link">
          <div className="min-w-0 flex-1 space-y-2">
            <p className="text-sm text-fg-muted">Open this link on the computer you want to connect. It works once and expires {relTime(p.expiresAt)}. Only you can use it.</p>
            <div className="flex gap-2"><Input readOnly value={p.link} aria-label="Pairing link" onFocus={(e) => e.currentTarget.select()} /><Button aria-label="Copy link" onClick={() => { void navigator.clipboard?.writeText(p.link); toast.success("Link copied"); }}><Copy />Copy</Button></div>
            <p className="text-xs text-fg-subtle">Typing the code by hand? It is <code className="font-mono text-fg">{p.code}</code>.</p>
          </div>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {qr && <img src={qr} alt="QR code for the pairing link" width={168} height={168} className="rounded-md border border-border" />}
        </div>
      )}
    </Card>
  );
}

function DeviceDetail({ id }: { id: string }) {
  const q = useDevice(id);
  const adm = useDeviceAdmin(true);
  if (q.isLoading) return <Skeleton className="h-64" />;
  if (q.error || !q.data) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const { device: d, policy, grants, activity, files, sessions } = q.data;
  void adm;
  return (
    <div className="space-y-5">
      <OfflineNotice d={d} />
      <Tabs defaultValue="perms">
        <TabsList><TabsTrigger value="perms">Permissions</TabsTrigger><TabsTrigger value="folders">Folders</TabsTrigger><TabsTrigger value="activity">Activity</TabsTrigger><TabsTrigger value="files">Server copies</TabsTrigger></TabsList>
        <TabsContent value="perms" className="space-y-4 pt-4"><PermissionSwitches d={d} orgPolicy={policy} /></TabsContent>
        <TabsContent value="folders" className="pt-4">{d.tier === 0 ? <p className="text-sm text-fg-subtle">This is a browser connection. It only sees folders you pick in the tab, and only while the tab stays open.</p> : <GrantsEditor key={d.grantVersion} device={d} grants={grants} />}</TabsContent>
        <TabsContent value="activity" className="pt-4">
          {activity.length === 0 ? <p className="text-sm text-fg-subtle">Nothing yet.</p> : <ul className="divide-y divide-border-subtle rounded-lg border border-border">{activity.map((a) => <li key={a.id} className="flex items-center gap-3 px-3 py-2 text-sm"><span className="w-28 shrink-0 text-fg-muted">{a.kind}</span><span className="min-w-0 flex-1 truncate font-mono text-xs">{a.path}</span><Badge tone={a.status === "done" ? "success" : "neutral"}>{a.status}</Badge><span className="text-xs text-fg-subtle">{relTime(a.at)}</span></li>)}</ul>}
          <p className="mt-3 text-xs text-fg-subtle">{sessions.length} connection{sessions.length === 1 ? "" : "s"}, last {sessions[0] ? dateTime(sessions[0].connectedAt) : "never"}. File contents are never shown here; the agent trail keeps them sealed.</p>
        </TabsContent>
        <TabsContent value="files" className="pt-4">
          {files.length === 0 ? <p className="text-sm text-fg-subtle">No files have been copied to our server. They are deleted automatically after {policy.retentionDays} days.</p> : <ul className="divide-y divide-border-subtle rounded-lg border border-border">{files.map((f) => <li key={f.path} className="flex items-center gap-3 px-3 py-2 text-sm"><span className="min-w-0 flex-1 truncate font-mono text-xs">{f.path}</span><span className="text-xs text-fg-subtle">v{f.version} · {(f.size / 1024).toFixed(1)} KB · deleted {relTime(f.expiresAt)}</span></li>)}</ul>}
        </TabsContent>
      </Tabs>
      <KillButtons d={d} />
    </div>
  );
}

function PolicyPanel() {
  const qc = useQueryClient();
  const q = useDeviceAdmin(true);
  const [p, setP] = useState<DesktopPolicyT | null>(null);
  const [folders, setFolders] = useState("");
  useEffect(() => { if (q.data && !p) { setP(q.data.policy); setFolders(q.data.policy.allowedFolders.join("\n")); } }, [q.data, p]);
  const save = useMutation({ mutationFn: (x: DesktopPolicyT) => api.devices.setPolicy(x), onSuccess: () => { toast.success("Policy saved"); void qc.invalidateQueries({ queryKey: ["devices"] }); }, onError: (e: Error) => toast.error(e.message) });
  if (!q.data || !p) return <Skeleton className="h-40" />;
  const row = (k: "filesSyncEnabled" | "machineControlEnabled" | "screenControlEnabled" | "requireApprovalForWrites", label: string) => <label className="flex items-center gap-3 text-sm text-fg"><Switch checked={p[k]} onCheckedChange={(v) => setP({ ...p, [k]: v })} aria-label={label} />{label}</label>;
  return (
    <Card className="space-y-4 p-4">
      <div className="grid gap-2 sm:grid-cols-2">{row("filesSyncEnabled", "Allow “Download and work on our server”")}{row("machineControlEnabled", "Allow “Work on my machine remotely”")}{row("screenControlEnabled", "Allow screen, keyboard and mouse control")}{row("requireApprovalForWrites", "Require approval for every write")}</div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Keep server copies for (days)"><Input type="number" min={1} max={365} value={p.retentionDays} onChange={(e) => setP({ ...p, retentionDays: Number(e.target.value) })} /></Field>
        <Field label="Largest file (MB)"><Input type="number" min={0.001} value={p.maxFileMb} onChange={(e) => setP({ ...p, maxFileMb: Number(e.target.value) })} /></Field>
      </div>
      <div>
        <p className="mb-1 text-sm font-medium text-fg">Transfer limits</p>
        <p className="mb-2 text-xs text-fg-subtle">Slow down or cap what Desktop Link copies to and from our server. 0 means the server default (usually no limit). A paused transfer resumes by itself; a daily cap resets at midnight UTC.</p>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {([
            ["deviceUploadKbps", "Upload speed per computer (kbit/s)"], ["deviceDownloadKbps", "Download speed per computer (kbit/s)"],
            ["orgUploadKbps", "Upload speed, whole organisation (kbit/s)"], ["orgDownloadKbps", "Download speed, whole organisation (kbit/s)"],
            ["deviceDailyUploadMb", "Daily upload per computer (MB)"], ["deviceDailyDownloadMb", "Daily download per computer (MB)"],
            ["orgDailyUploadMb", "Daily upload, whole organisation (MB)"], ["orgDailyDownloadMb", "Daily download, whole organisation (MB)"],
          ] as const).map(([k, label]) => <Field key={k} label={label}><Input type="number" min={0} value={p[k] ?? 0} onChange={(e) => setP({ ...p, [k]: Math.max(0, Number(e.target.value) || 0) })} /></Field>)}
        </div>
      </div>
      <Field label="Only these folders may be granted (one per line, empty means any)" help="Admins can see which computers are connected and revoke them. They never see file contents."><textarea className="min-h-20 w-full rounded-md border border-border bg-surface p-2 font-mono text-xs" value={folders} onChange={(e) => setFolders(e.target.value)} aria-label="Allowed folders" /></Field>
      <div className="flex justify-end"><Button variant="primary" loading={save.isPending} onClick={() => save.mutate({ ...p, allowedFolders: folders.split("\n").map((s) => s.trim()).filter(Boolean) })}>Save policy</Button></div>
      <div>
        <p className="mb-2 text-sm font-medium text-fg">All computers in this organisation</p>
        {q.data.devices.length === 0 ? <p className="text-sm text-fg-subtle">None.</p> : <ul className="divide-y divide-border-subtle rounded-lg border border-border">{q.data.devices.map((d: DeviceT) => <li key={d.id} className="flex items-center gap-3 px-3 py-2 text-sm"><span className="min-w-0 flex-1 truncate">{d.name} <span className="text-fg-subtle">· {d.ownerName ?? d.ownerEmail ?? d.ownerId}</span></span><DeviceStatus d={d} />{d.status === "active" && <Button size="xs" variant="danger-ghost" onClick={() => api.devices.revoke(d.id).then(() => { toast.success("Revoked"); void qc.invalidateQueries({ queryKey: ["devices"] }); })}>Revoke</Button>}</li>)}</ul>}
      </div>
    </Card>
  );
}

export default function DevicesPage() {
  const devices = useDevices();
  const prompts = useDevicePrompts();
  const proposals = useProposals();
  const admin = useCan("catalog.manage");
  const [sel, setSel] = useState<string | null>(null);
  const [showGone, setShowGone] = useState(false);
  const list = [...(devices.data ?? [])].sort((a, b) => Number(b.status === "active") - Number(a.status === "active") || Number(b.online) - Number(a.online) || (b.lastSeenAt ?? b.createdAt).localeCompare(a.lastSeenAt ?? a.createdAt));
  const gone = list.filter((d) => d.status === "revoked");
  const shown = showGone ? list : list.filter((d) => d.status !== "revoked" || d.id === sel);
  const selected = sel ?? list.find((d) => d.status === "active")?.id ?? null;
  const pending = (proposals.data ?? []).filter((p) => p.status === "pending");
  const recent = (proposals.data ?? []).filter((p) => p.status !== "pending").slice(0, 8);
  return (
    <Page>
      <PageHeader title="Devices" description="Let a Desktop Assistant work with your own computer. You decide what it may touch, you approve every change, and you can stop it with one click." />
      <div className="space-y-8">
        {(prompts.data?.length ?? 0) > 0 && <Section title="Waiting for your answer" description="The agent is paused until you decide."><div className="space-y-3">{prompts.data!.map((p) => <PromptCard key={p.id} p={p} />)}</div></Section>}
        {pending.length > 0 && <Section title="Proposed changes" description="Nothing on your computer changes until you approve."><Card className="divide-y divide-border-subtle p-0">{pending.map((p) => <ProposalRow key={p.id} p={p} />)}</Card></Section>}
        <Section title="Your computers" description="A computer connects outward only. Nothing can reach in.">
          {devices.isLoading ? <Skeleton className="h-24" /> : devices.error ? <ErrorState error={devices.error} onRetry={() => devices.refetch()} /> : list.length === 0 ? <EmptyState icon={<Laptop />} title="No computer connected" description="Create a pairing link below, open it on the computer, and follow the steps." /> : (
            <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
              <ul className="space-y-2" aria-label="Computers">{shown.map((d) => <li key={d.id}><button type="button" data-testid={`device-${d.id}`} onClick={() => setSel(d.id)} aria-current={selected === d.id} className={`flex w-full items-center gap-3 rounded-lg border p-3 text-left ${selected === d.id ? "border-border-strong bg-surface-2" : "border-border hover:bg-surface-2"}`}><DeviceIcon /><span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium text-fg">{d.name}</span><span className="block text-xs text-fg-subtle">{d.os} · {d.tier === 0 ? "Browser tab" : "Kazini Link"}</span></span><DeviceStatus d={d} /></button></li>)}{gone.length > 0 && <li><Button size="xs" variant="ghost" onClick={() => setShowGone((v) => !v)}>{showGone ? "Hide" : "Show"} {gone.length} disconnected</Button></li>}</ul>
              {selected && <Card className="p-4"><DeviceDetail id={selected} /></Card>}
            </div>
          )}
        </Section>
        <Section title="Connect a computer" description="Two ways: a quick one that works only while a tab is open, or the Kazini Link app that stays connected."><PairingPanel /></Section>
        {recent.length > 0 && <Section title="Recent proposals"><Card className="divide-y divide-border-subtle p-0">{recent.map((p) => <ProposalRow key={p.id} p={p} />)}</Card></Section>}
        <Section title="Alerts" description="Choose which things reach you, and how: in the app, by e-mail or as a browser notification."><AlertPrefs /></Section>
        {admin && <Section title="Organisation policy" description="Applies to every computer in this organisation."><PolicyPanel /></Section>}
      </div>
    </Page>
  );
}
