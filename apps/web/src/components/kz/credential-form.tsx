"use client";
import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { qk } from "@/lib/queries";
import type { Connector, ConnectorAuthTypeT, Credential } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/states";
import { ConnectorMark } from "@/components/kz/portrait";
import { useCan } from "@/lib/permissions";
import { relTime } from "@/lib/format";
import { KeyRound, Trash2 } from "lucide-react";

export const AUTH_LABEL: Record<string, string> = { none: "No sign-in", api_key: "API key", bearer: "Access token", basic: "Username & password", oauth2: "OAuth token", custom: "Custom credentials" };
export type CredType = Credential["type"];
interface FieldDef { key: string; label: string; secret: boolean; optional?: boolean; help?: string; placeholder?: string }

/** Secret fields per auth type, for connectors that accept several (the generic HTTP connector). */
const TYPE_FIELDS: Record<Exclude<CredType, "custom">, FieldDef[]> = {
  bearer: [{ key: "token", label: "Access token", secret: true }],
  oauth2: [{ key: "accessToken", label: "OAuth access token", secret: true }],
  api_key: [{ key: "apiKey", label: "API key", secret: true }],
  basic: [{ key: "username", label: "Username", secret: false }, { key: "password", label: "Password", secret: true }],
};
const HOST_RE = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$|^localhost$|^(\d{1,3}\.){3}\d{1,3}$/i;

/** Connectors a credential can be added for: their own auth, or a list of accepted types (http). */
export function credentialConnectors(cs: Connector[]) {
  return cs.filter((c) => c.auth.type !== "none" || (c.auth.accepts?.length ?? 0) > 0);
}
export function credentialTypesFor(c: Connector): CredType[] {
  if (c.auth.accepts?.length) return c.auth.accepts.filter((t): t is CredType => t !== "none" && t !== "custom");
  return [(c.auth.type === "none" ? "custom" : c.auth.type) as CredType];
}
/** True for connectors that send a credential to arbitrary URLs and so must bind it to hosts. */
export const needsHostBinding = (c: Connector) => c.auth.fields.some((f) => f.key === "allowedHosts");

export function fieldsFor(c: Connector, type: CredType): FieldDef[] {
  if (!c.auth.accepts?.length) return c.auth.fields;
  const secret = type === "custom" ? [] : TYPE_FIELDS[type];
  const binding: FieldDef[] = c.auth.fields.map((f) => f.key === "allowedHosts"
    ? { ...f, label: "Allowed hosts", optional: false, help: "Comma separated. The credential is only ever sent to these hosts. Use *.example.com for subdomains.", placeholder: "api.example.co.ke, *.example.co.ke" }
    : f.key === "baseUrl" ? { ...f, label: "Base URL", optional: true, help: "Optional. Its host is allowed too.", placeholder: "https://api.example.co.ke" } : f);
  return [...secret, ...binding];
}

/** Returns field errors keyed by field key (empty object = valid). Pure, for tests. */
export function validateCredential(c: Connector, type: CredType, data: Record<string, string>): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const f of fieldsFor(c, type)) {
    const v = data[f.key]?.trim() ?? "";
    if (f.key === "allowedHosts") {
      const hosts = v.split(/[\s,]+/).filter(Boolean);
      if (!hosts.length && !data.baseUrl?.trim()) errors.allowedHosts = "Add at least one host this credential may be sent to.";
      const bad = hosts.find((h) => !HOST_RE.test(h));
      if (bad) errors.allowedHosts = `"${bad}" isn't a hostname. Use names like api.example.com, without https:// or paths.`;
      continue;
    }
    if (f.key === "baseUrl" && v) {
      try { const u = new URL(v); if (!/^https?:$/.test(u.protocol)) throw new Error(); } catch { errors.baseUrl = "Enter a full URL starting with https://"; }
      continue;
    }
    if (!f.optional && !v) errors[f.key] = `Enter the ${f.label.toLowerCase()}`;
  }
  return errors;
}

export function AddCredentialDialog({ connectors, initial, onClose, connection = false, canShare = false }: { connectors: Connector[]; initial?: string; onClose: () => void; connection?: boolean; canShare?: boolean }) {
  const [shared, setShared] = useState(false);
  const qc = useQueryClient();
  const options = useMemo(() => credentialConnectors(connectors), [connectors]);
  const [key, setKey] = useState(initial ?? options[0]?.key ?? "");
  const c = options.find((x) => x.key === key);
  const types = c ? credentialTypesFor(c) : [];
  const [type, setType] = useState<CredType>(types.includes("bearer") ? "bearer" : types[0] ?? "api_key");
  const [name, setName] = useState("");
  const [data, setData] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState(false);
  const fields = c ? fieldsFor(c, type) : [];
  const errors = c ? validateCredential(c, type, data) : { connector: "Choose an app" };
  const valid = Object.keys(errors).length === 0;
  const create = useMutation({
    mutationFn: () => {
      // Send only the fields this type uses, trimmed; drop empty optional ones.
      const payload = Object.fromEntries(fields.map((f) => [f.key, (data[f.key] ?? "").trim()]).filter(([, v]) => v));
      const body = { name: name.trim() || `${c!.name} credential`, connector: key, type, data: payload };
      return connection ? api.connections.create({ ...body, shared: canShare && shared }) : api.credentials.create(body);
    },
    onSuccess: (cr) => { toast.success("Credential saved", { description: `${cr.name} is encrypted. Only its hint (${cr.maskedHint}) is ever shown again.` }); void qc.invalidateQueries({ queryKey: ["connections"] }); void qc.invalidateQueries({ queryKey: ["setup"] }); void qc.invalidateQueries({ queryKey: qk.credentials }); onClose(); },
    onError: (e: Error) => toast.error("Couldn't save the credential", { description: e.message }),
  });
  const switchConnector = (v: string) => {
    setKey(v); setData({}); setTouched(false);
    const next = options.find((x) => x.key === v);
    const ts = next ? credentialTypesFor(next) : [];
    setType(ts.includes("bearer") ? "bearer" : ts[0] ?? "api_key");
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent title={connection ? "Connect" : "Add credential"} description="Secrets are encrypted with AES-256-GCM and never shown again. Agents only use them through actions you grant."
        footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={create.isPending} onClick={() => { setTouched(true); if (valid) create.mutate(); }}>Save credential</Button></>}>
        <form className="space-y-4" autoComplete="off" onSubmit={(e) => { e.preventDefault(); setTouched(true); if (valid) create.mutate(); }}>
          <Field label="App"><Select value={key} onValueChange={switchConnector} options={options.map((x) => ({ value: x.key, label: x.name }))} /></Field>
          {types.length > 1 && <Field label="Sign-in method"><Select value={type} onValueChange={(v) => { setType(v as CredType); setData((d) => ({ allowedHosts: d.allowedHosts ?? "", baseUrl: d.baseUrl ?? "" })); }} options={types.map((t) => ({ value: t, label: AUTH_LABEL[t] ?? t }))} /></Field>}
          {connection && canShare && (
            <label className="flex items-start gap-2 rounded-md border border-border px-3 py-2 text-sm text-fg-muted">
              <input type="checkbox" className="mt-0.5 accent-[var(--accent)]" checked={shared} onChange={(e) => setShared(e.target.checked)} />
              <span><span className="font-medium text-fg">Share with everyone in the organisation</span><br /><span className="text-xs text-fg-subtle">Anyone&apos;s agents can use it. Leave off to keep it for your own runs only.</span></span>
            </label>
          )}
          <Field label="Name" help="How people will recognise it when granting tools."><Input value={name} onChange={(e) => setName(e.target.value)} placeholder={c ? `${c.name} (production)` : ""} /></Field>
          {c && needsHostBinding(c) && <p className="rounded-md border border-border bg-surface-2/60 px-3 py-2 text-xs text-fg-subtle">The HTTP connector can call any URL, so a credential must be bound to the hosts it is meant for. Requests to any other host are refused before the secret leaves Kazini.</p>}
          {fields.map((f) => (
            <Field key={`${type}-${f.key}`} label={f.label} optional={f.optional} help={f.help} error={touched ? errors[f.key] : undefined}>
              <Input type={f.secret ? "password" : "text"} autoComplete={f.secret ? "new-password" : "off"} spellCheck={false} placeholder={f.placeholder} className={f.secret ? "font-mono" : undefined} value={data[f.key] ?? ""} onChange={(e) => setData((d) => ({ ...d, [f.key]: e.target.value }))} />
            </Field>
          ))}
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function CredentialsTable({ creds, connectors }: { creds: Credential[]; connectors: Connector[] }) {
  const qc = useQueryClient();
  const canManage = useCan("credentials.manage");
  const [deleting, setDeleting] = useState<Credential | null>(null);
  const del = useMutation({ mutationFn: (id: string) => api.credentials.remove(id), onSuccess: () => { toast.success("Credential deleted"); qc.invalidateQueries({ queryKey: qk.credentials }); setDeleting(null); }, onError: (e: Error) => toast.error(e.message) });
  if (!creds.length) return <EmptyState icon={<KeyRound />} title="No credentials yet" description="Add one to let workflows and agents use an app on your behalf." />;
  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead><tr className="border-b border-border text-left text-xs text-fg-subtle"><th className="px-4 py-2.5 font-medium">Name</th><th className="px-3 py-2.5 font-medium">Secret</th><th className="px-3 py-2.5 font-medium">Added by</th><th className="px-3 py-2.5 font-medium">Added</th><th className="w-12 px-4 py-2.5" /></tr></thead>
          <tbody className="divide-y divide-border-subtle">
            {creds.map((cr) => { const c = connectors.find((x) => x.key === cr.connector); return (
              <tr key={cr.id}>
                <td className="px-4 py-2.5"><div className="flex items-center gap-3">{c ? <ConnectorMark name={c.name} category={c.category} icon={c.icon} iconType={c.iconType} size={28} /> : null}<span><span className="block font-medium text-fg">{cr.name}</span><span className="block text-xs text-fg-subtle">{c?.name ?? cr.connector} · {AUTH_LABEL[cr.type] ?? cr.type}</span></span></div></td>
                <td className="px-3 py-2.5"><code className="font-mono text-[12px] text-fg-muted">{cr.maskedHint}</code>{cr.maskedHint.includes("expired") && <Badge tone="danger" className="ml-2">Expired</Badge>}</td>
                <td className="px-3 py-2.5 text-fg-muted">{cr.createdByName}</td>
                <td className="px-3 py-2.5 text-fg-muted">{cr.lastUsedAt ? `Used ${relTime(cr.lastUsedAt)}` : relTime(cr.createdAt)}</td>
                <td className="px-4 py-2.5 text-right">{canManage && <Button variant="ghost" size="icon-sm" aria-label={`Delete ${cr.name}`} onClick={() => setDeleting(cr)}><Trash2 /></Button>}</td>
              </tr>
            ); })}
          </tbody>
        </table>
      </div>
      <Dialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)}>
        <DialogContent size="sm" title={`Delete ${deleting?.name}?`} description="Workflow steps and agent tools using it will fail until another credential is chosen. This can't be undone."
          footer={<><Button onClick={() => setDeleting(null)}>Keep it</Button><Button variant="danger" loading={del.isPending} onClick={() => deleting && del.mutate(deleting.id)}>Delete credential</Button></>} />
      </Dialog>
    </>
  );
}

