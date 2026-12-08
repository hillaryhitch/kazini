"use client";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, FileDiff, FolderLock, Laptop, Power, ShieldAlert, Trash2, Plus } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { qk, useDeviceNotes, useDevicePrompts, useProposals } from "@/lib/queries";
import { relTime, dateTime } from "@/lib/format";
import type { DeviceGrantT, DevicePromptT, DeviceT, ProposalT } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Switch, Skeleton } from "@/components/ui/misc";
import { cn } from "@/lib/utils";

const refresh = (qc: ReturnType<typeof useQueryClient>) => qc.invalidateQueries({ queryKey: ["devices"] });

export const PROMPT_TITLE: Record<DevicePromptT["kind"], string> = {
  folder_access: "Open a folder", delete: "Delete a file", overwrite: "Replace a file", command: "Run a command",
  screen: "Look at your screen", keyboard: "Use your keyboard and mouse", egress: "Send something off this computer",
};
/** Kinds that only the person at the machine may approve, in the native dialog. */
export const LOCAL_ONLY = new Set<DevicePromptT["kind"]>(["delete", "command", "screen", "keyboard"]);

export function PromptCard({ p }: { p: DevicePromptT }) {
  const qc = useQueryClient();
  const decide = useMutation({
    mutationFn: (v: { d: "approved" | "rejected"; s: "once" | "task" | "always" }) => api.devices.decidePrompt(p.id, v.d, v.s),
    onSuccess: () => { toast.success("Answered"); void refresh(qc); },
    onError: (e: Error) => toast.error(e.message),
  });
  const local = LOCAL_ONLY.has(p.kind);
  return (
    <Card className="border-border-strong p-4" data-testid="device-prompt">
      <div className="flex items-start gap-3">
        <ShieldAlert className="mt-0.5 size-5 text-fg" aria-hidden />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-semibold text-fg">{PROMPT_TITLE[p.kind]} <span className="font-normal text-fg-subtle">on {p.deviceName}</span></p>
          <p className="text-sm text-fg-muted">{p.summary}</p>
          {(p.detail.path || p.detail.folder || p.detail.command) && <p className="break-all rounded-md bg-surface-2 px-2 py-1 font-mono text-xs text-fg">{p.detail.command ?? p.detail.path ?? p.detail.folder}</p>}
          <p className="text-xs text-fg-subtle">Asked {relTime(p.createdAt)}. Expires {relTime(p.expiresAt)}.</p>
          {local && <p className="text-xs text-fg-subtle">For your safety this one is confirmed in the dialog on the computer itself. Answering here only declines.</p>}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="ghost" loading={decide.isPending} onClick={() => decide.mutate({ d: "rejected", s: "once" })}>Deny</Button>
        {!local && (<>
          <Button size="sm" onClick={() => decide.mutate({ d: "approved", s: "once" })}>Allow once</Button>
          <Button size="sm" onClick={() => decide.mutate({ d: "approved", s: "task" })}>For this task</Button>
          {p.kind === "folder_access" && <Button size="sm" variant="primary" onClick={() => decide.mutate({ d: "approved", s: "always" })}>Always for this folder</Button>}
        </>)}
      </div>
    </Card>
  );
}

const STATUS_TONE: Record<string, "neutral" | "success" | "warning" | "danger"> = { pending: "warning", applied: "success", approved: "neutral", conflict: "warning", kept_both: "neutral", failed: "danger", rejected: "neutral", expired: "neutral" };
export function ProposalRow({ p }: { p: ProposalT }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const detail = useQuery({ queryKey: ["devices", "proposal", p.id], queryFn: () => api.devices.proposal(p.id), enabled: open });
  const decide = useMutation({
    mutationFn: (d: "approved" | "rejected") => api.devices.decideProposal(p.id, d),
    onSuccess: (r) => { toast.success(r.queued ? "Approved. It will be applied when the computer is online." : "Done"); setOpen(false); void refresh(qc); },
    onError: (e: Error) => toast.error(e.message),
  });
  const pending = p.status === "pending";
  return (
    <>
      <div className="flex items-center gap-3 px-4 py-3" data-testid="proposal-row">
        <FileDiff className="size-4 shrink-0 text-fg-subtle" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-[13px] text-fg">{p.path}</p>
          <p className="text-xs text-fg-subtle">{p.kind === "new" ? "New file" : "Change"} proposed {relTime(p.createdAt)}{p.deviceName ? ` for ${p.deviceName}` : ""}{p.status === "kept_both" ? ". Your local file had changed, so both copies were kept." : ""}{p.status === "conflict" ? ". Your local file changed in a way that needs you to choose." : ""}</p>
        </div>
        <Badge tone={STATUS_TONE[p.status] ?? "neutral"}>{p.status.replace("_", " ")}</Badge>
        <Button size="sm" onClick={() => setOpen(true)}>{pending ? "Review" : "View"}</Button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="lg" title="Proposed change" description={`${p.path}. Nothing on your computer is replaced until you approve, and a file you changed since is never overwritten.`}
          footer={pending ? (<><Button variant="ghost" loading={decide.isPending} onClick={() => decide.mutate("rejected")}>Reject</Button><Button variant="primary" loading={decide.isPending} onClick={() => decide.mutate("approved")}>Approve and apply</Button></>) : undefined}>
          {detail.isLoading ? <Skeleton className="h-40" /> : detail.data ? (
            <div className="space-y-3">
              {detail.data.diff ? <pre aria-label="Diff" className="max-h-80 overflow-auto rounded-md border border-border bg-surface-2 p-3 font-mono text-xs leading-5">{detail.data.diff.split("\n").map((l, i) => <span key={i} className={cn("block", l.startsWith("+") && "bg-success-soft text-success", l.startsWith("-") && "bg-danger-soft text-danger")}>{l || " "}</span>)}</pre>
                : detail.data.preview ? <pre aria-label="Preview" className="max-h-80 overflow-auto rounded-md border border-border bg-surface-2 p-3 font-mono text-xs leading-5">{detail.data.preview}</pre>
                : <p className="text-sm text-fg-subtle">No text preview is available for this file ({detail.data.size.toLocaleString()} bytes).</p>}
              <p className="text-xs text-fg-subtle">Decided {p.decidedAt ? dateTime(p.decidedAt) : "not yet"}. Expires {relTime(p.expiresAt)}.</p>
            </div>
          ) : <p className="text-sm text-danger">Could not load the proposal.</p>}
        </DialogContent>
      </Dialog>
    </>
  );
}

export function GrantsEditor({ device, grants }: { device: DeviceT; grants: DeviceGrantT[] }) {
  const qc = useQueryClient();
  const [rows, setRows] = useState<DeviceGrantT[]>(grants);
  const [path, setPath] = useState("");
  const dirty = JSON.stringify(rows.map(({ id: _i, ...r }) => r)) !== JSON.stringify(grants.map(({ id: _i, ...r }) => r));
  const save = useMutation({
    mutationFn: () => api.devices.setGrants(device.id, rows.map(({ id: _i, ...r }) => r)),
    onSuccess: () => { toast.success("Folder access saved"); void refresh(qc); },
    onError: (e: Error) => toast.error(e.message),
  });
  const set = (i: number, k: "read" | "write" | "delete", v: boolean) => setRows((r) => r.map((g, j) => (j === i ? { ...g, [k]: v, read: k === "read" ? v : g.read || v } : g)));
  const add = () => { const p = path.trim(); if (!p) return; setRows((r) => [...r, { path: p, read: true, write: false, delete: false, expiresAt: null }]); setPath(""); };
  return (
    <div className="space-y-3">
      <p className="text-sm text-fg-subtle">Only these folders. Read, change and delete are separate rights. Your SSH keys, keychains, password stores, browser profiles, cloud credentials and .env files are always off limits.</p>
      {rows.length === 0 && <p className="rounded-md border border-dashed border-border p-3 text-sm text-fg-subtle">No folders yet. The agent cannot see any files.</p>}
      <ul className="divide-y divide-border-subtle rounded-lg border border-border">
        {rows.map((g, i) => (
          <li key={`${g.path}-${i}`} className="flex flex-wrap items-center gap-3 px-3 py-2">
            <FolderLock className="size-4 text-fg-subtle" aria-hidden />
            <span className="min-w-0 flex-1 break-all font-mono text-[13px] text-fg">{g.path}</span>
            {(["read", "write", "delete"] as const).map((k) => (
              <label key={k} className="flex items-center gap-1.5 text-xs text-fg-muted"><Switch checked={g[k]} onCheckedChange={(v) => set(i, k, v)} aria-label={`${k} ${g.path}`} />{k}</label>
            ))}
            <Button size="icon-sm" variant="danger-ghost" aria-label={`Remove ${g.path}`} onClick={() => setRows((r) => r.filter((_, j) => j !== i))}><Trash2 /></Button>
          </li>
        ))}
      </ul>
      <div className="flex gap-2">
        <Input value={path} onChange={(e) => setPath(e.target.value)} placeholder={device.os === "windows" ? "C:\\Users\\you\\Documents\\Projects" : "/Users/you/Documents/Projects"} aria-label="Folder path" onKeyDown={(e) => e.key === "Enter" && add()} />
        <Button onClick={add} disabled={!path.trim()}><Plus />Add folder</Button>
        <Button variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate()}>Save</Button>
      </div>
    </div>
  );
}

export function PermissionSwitches({ d, orgPolicy }: { d: DeviceT; orgPolicy: { filesSyncEnabled: boolean; machineControlEnabled: boolean; screenControlEnabled: boolean } }) {
  const qc = useQueryClient();
  const upd = useMutation({
    mutationFn: (b: Parameters<typeof api.devices.update>[1]) => api.devices.update(d.id, b),
    onSuccess: () => void refresh(qc), onError: (e: Error) => toast.error(e.message),
  });
  const rows = [
    { k: "filesSync" as const, id: "kazini:files.sync", title: "Download and work on our server", body: "Kazini may copy the files you share to its server workspace and work on them there. They are encrypted, screened for secrets, and deleted automatically. Results come back as proposals you approve first.", on: d.filesSync, allowed: orgPolicy.filesSyncEnabled },
    { k: "machineControl" as const, id: "kazini:machine.control", title: "Work on my machine remotely", body: "The agent may read, edit, create and move files in the folders you grant, run commands from an approved list, and use your browser through the extension. Deleting and unknown commands always ask you first.", on: d.machineControl, allowed: orgPolicy.machineControlEnabled },
  ];
  return (
    <div className="space-y-3">
      {rows.map((r) => (
        <div key={r.k} className="flex items-start gap-3 rounded-lg border border-border p-3">
          <Switch checked={r.on} disabled={!r.allowed || d.status === "revoked"} onCheckedChange={(v) => upd.mutate({ [r.k]: v })} aria-label={r.title} className="mt-0.5" />
          <div className="min-w-0 flex-1"><p className="text-sm font-medium text-fg">{r.title} <code className="ml-1 text-2xs text-fg-subtle">{r.id}</code></p><p className="text-sm text-fg-subtle">{r.body}</p>{!r.allowed && <p className="mt-1 text-xs text-warning">Your organisation has turned this off.</p>}</div>
        </div>
      ))}
      <div className={cn("flex items-start gap-3 rounded-lg border border-border p-3", !d.machineControl && "opacity-60")}>
        <Switch checked={d.screenControl} disabled={!d.machineControl || !orgPolicy.screenControlEnabled || d.status === "revoked"} onCheckedChange={(v) => upd.mutate({ screenControl: v })} aria-label="See my screen and use keyboard and mouse" className="mt-0.5" />
        <div><p className="text-sm font-medium text-fg">See my screen and use keyboard and mouse</p><p className="text-sm text-fg-subtle">Off by default and needs “Work on my machine remotely”. Every use asks you on the computer first.</p></div>
      </div>
      <label className="flex items-center gap-2 text-sm text-fg-muted">Switch both off automatically after
        <select aria-label="Permission expiry" className="h-8 rounded-md border border-border bg-surface px-2 text-sm" value={d.permsExpiresAt ? "custom" : "never"} onChange={(e) => { const h = e.target.value; upd.mutate({ permsExpiresAt: h === "never" ? null : new Date(Date.now() + Number(h) * 3_600_000).toISOString() }); }}>
          <option value="never">never (until I turn them off)</option>
          {d.permsExpiresAt && <option value="custom">{dateTime(d.permsExpiresAt)}</option>}
          <option value="1">1 hour</option><option value="8">8 hours</option><option value="24">1 day</option><option value="168">7 days</option>
        </select>
      </label>
    </div>
  );
}

export function KillButtons({ d }: { d: DeviceT }) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const kill = useMutation({ mutationFn: (k: boolean) => api.devices.kill(d.id, k), onSuccess: () => void refresh(qc), onError: (e: Error) => toast.error(e.message) });
  const revoke = useMutation({ mutationFn: () => api.devices.revoke(d.id), onSuccess: () => { toast.success("Computer disconnected"); setConfirm(false); void refresh(qc); }, onError: (e: Error) => toast.error(e.message) });
  if (d.status === "revoked") return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant={d.killed ? "primary" : "secondary"} onClick={() => kill.mutate(!d.killed)} loading={kill.isPending}><Power />{d.killed ? "Resume" : "Pause everything"}</Button>
      <Button variant="danger-ghost" onClick={() => setConfirm(true)}>Disconnect this computer</Button>
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent size="sm" title="Disconnect this computer?" description="The agent loses access immediately and the key on the computer stops working. Files already on our server stay until they expire or you delete them." footer={<><Button variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button><Button variant="danger" loading={revoke.isPending} onClick={() => revoke.mutate()}>Disconnect</Button></>} />
      </Dialog>
    </div>
  );
}

export function DeviceStatus({ d }: { d: DeviceT }) {
  if (d.status === "revoked") return <Badge tone="danger">Disconnected</Badge>;
  if (d.killed) return <Badge tone="warning" dot>Paused</Badge>;
  return d.online ? <Badge tone="success" dot>Online</Badge> : <Badge tone="neutral">Offline{d.lastSeenAt ? ` · seen ${relTime(d.lastSeenAt)}` : ""}</Badge>;
}
export const DeviceIcon = () => <Laptop className="size-5 text-fg-subtle" aria-hidden />;
export const OfflineNotice = ({ d }: { d: DeviceT }) => !d.online && d.status === "active" && (d.filesSync || d.machineControl) ? (
  <p role="status" className="flex items-start gap-2 rounded-md border border-border bg-surface-2 p-3 text-sm text-fg-muted"><AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />This computer is offline. The agent keeps working on the copies already on our server and queues any changes. Nothing is applied to your files until the computer is back and each file passes a conflict check.</p>
) : null;

/** Home-page alert: things on a computer that need the person, or finished while they were away. */
export function DesktopAlert() {
  const notes = useDeviceNotes();
  const prompts = useDevicePrompts();
  const proposals = useProposals();
  const qc = useQueryClient();
  const unread = (notes.data?.notifications ?? []).filter((n) => !n.read);
  const nPrompts = prompts.data?.length ?? 0;
  const nProps = (proposals.data ?? []).filter((p) => p.status === "pending").length;
  if (!unread.length && !nPrompts && !nProps) return null;
  return (
    <section aria-label="Your computer" role="status" data-testid="desktop-alert" className="mb-5 rounded-lg border border-border-strong bg-surface p-4">
      <div className="flex flex-wrap items-center gap-3">
        <Laptop className="size-5" aria-hidden />
        <p className="min-w-0 flex-1 text-sm text-fg">
          {nPrompts > 0 && <>{nPrompts} question{nPrompts === 1 ? "" : "s"} from the agent about your computer. </>}
          {nProps > 0 && <>{nProps} proposed change{nProps === 1 ? "" : "s"} to approve. </>}
          {unread.length > 0 && !nPrompts && !nProps && <>{unread[0]!.title}. </>}
        </p>
        <Button asChild size="sm" variant="primary"><a href="/devices">Open Devices</a></Button>
        {unread.length > 0 && <Button size="sm" variant="ghost" onClick={() => api.devices.readNotifications().then(() => qc.invalidateQueries({ queryKey: ["devices"] }))}>Dismiss</Button>}
      </div>
      {unread.length > 0 && <ul className="mt-2 space-y-1 pl-8 text-sm text-fg-muted">{unread.slice(0, 3).map((n) => <li key={n.id}><span className="font-medium text-fg">{n.title}</span> {n.body}</li>)}</ul>}
    </section>
  );
}
