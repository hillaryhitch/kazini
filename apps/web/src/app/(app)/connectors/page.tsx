"use client";
import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import * as D from "@radix-ui/react-dialog";
import { KeyRound, Plug, Plus, Search, Sparkles, Trash2, AlertTriangle, CheckCircle2 } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { qk, useConnectors, useCredentials } from "@/lib/queries";
import { Can, useCan } from "@/lib/permissions";
import { relTime } from "@/lib/format";
import type { Connector, Credential } from "@/lib/types";
import { Page, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, SheetContent } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Segmented, Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { ConnectorMark } from "@/components/kz/portrait";
import { AddCredentialDialog, AUTH_LABEL, credentialConnectors, CredentialsTable } from "@/components/kz/credential-form";
import { cn } from "@/lib/utils";

const Logo = ({ c, size = 36 }: { c: Connector; size?: number }) => <ConnectorMark name={c.name} category={c.category} icon={c.icon} iconType={c.iconType} size={size} />;

function ConnectorSheet({ c, onClose, onAddCredential }: { c: Connector; onClose: () => void; onAddCredential: () => void }) {
  return (
    <D.Root open onOpenChange={(o) => !o && onClose()}>
      <SheetContent title={<span className="flex items-center gap-3"><Logo c={c} size={32} />{c.name}</span>} description={c.description} width={560}
        footer={credentialConnectors([c]).length ? <Can permission="credentials.manage"><Button variant="primary" onClick={onAddCredential}><KeyRound />Add credential</Button></Can> : undefined}>
        <dl className="mb-6 grid grid-cols-3 gap-3 text-sm">
          <div><dt className="text-xs text-fg-subtle">Category</dt><dd className="text-fg">{c.category}</dd></div>
          <div><dt className="text-xs text-fg-subtle">Sign-in</dt><dd className="text-fg">{c.auth.accepts?.length ? `Optional: ${c.auth.accepts.map((t) => AUTH_LABEL[t]).join(", ")}` : AUTH_LABEL[c.auth.type]}</dd></div>
          <div><dt className="text-xs text-fg-subtle">Source</dt><dd className="text-fg">{c.builtin === false ? "Generated for your org" : "Built in"}</dd></div>
        </dl>
        <h3 className="mb-2 text-sm font-semibold text-fg">Actions</h3>
        <ul className="space-y-2">
          {c.actions.map((a) => {
            const props = Object.entries(((a.inputSchema as { properties?: Record<string, { type?: string }> }).properties) ?? {});
            const req = ((a.inputSchema as { required?: string[] }).required) ?? [];
            return (
              <li key={a.key} className="rounded-lg border border-border p-3">
                <div className="flex items-center gap-2"><p className="text-sm font-medium text-fg">{a.name}</p><code className="font-mono text-2xs text-fg-subtle">{a.key}</code>{a.risk === "high" ? <Badge tone="warning" className="ml-auto">High risk, needs approval</Badge> : <Badge tone="outline" className="ml-auto">Low risk</Badge>}</div>
                <p className="mt-0.5 text-sm text-fg-subtle">{a.description}</p>
                {props.length > 0 && <p className="mt-2 flex flex-wrap gap-1">{props.map(([k, p]) => <span key={k} className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-fg-muted">{k}{req.includes(k) ? "*" : ""}<span className="text-fg-faint">: {p.type}</span></span>)}</p>}
              </li>
            );
          })}
        </ul>
      </SheetContent>
    </D.Root>
  );
}

function GenerateDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [mode, setMode] = useState<"url" | "spec">("url");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [spec, setSpec] = useState("");
  const [result, setResult] = useState<Connector | null>(null);
  const gen = useMutation({
    mutationFn: () => api.connectors.generate({ name: name.trim(), ...(mode === "url" ? { openapiUrl: url.trim() } : { openapiSpec: spec }) }),
    onSuccess: (c) => { setResult(c); qc.invalidateQueries({ queryKey: qk.connectors }); },
    onError: (e: Error) => toast.error(e.message),
  });
  const valid = name.trim() && (mode === "url" ? /^https:\/\//.test(url.trim()) : spec.trim().length > 20);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="lg" title={result ? `${result.name} is ready` : "Generate a connector from OpenAPI"} description={result ? "Available to everyone in your organisation. Review risk levels before granting it to agents." : "We map every operation to an action, then classify risk. Anything that writes is marked high risk."}
        footer={result ? <Button variant="primary" onClick={onClose}>Done</Button> : <><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!valid} loading={gen.isPending} onClick={() => gen.mutate()}><Sparkles />Generate connector</Button></>}>
        {result ? (
          <div className="space-y-4">
            {result.generator && (
              <p className="flex items-center gap-2 text-sm text-fg-muted"><CheckCircle2 className="size-4 text-success" />{result.generator.actionCount} of {result.generator.totalOperations} operations became actions{result.generator.llmPolished ? ", names and descriptions polished" : ""}.</p>
            )}
            {!!result.generator?.warnings.length && <ul className="space-y-1 rounded-md bg-warning-soft p-3 text-sm text-fg-muted">{result.generator.warnings.map((w) => <li key={w} className="flex gap-2"><AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />{w}</li>)}</ul>}
            <ul className="divide-y divide-border rounded-lg border border-border">{result.actions.map((a) => <li key={a.key} className="flex items-center gap-3 px-3 py-2.5"><span className="flex-1 text-sm"><b className="font-medium text-fg">{a.name}</b> <span className="text-fg-subtle">{a.description}</span></span>{a.risk === "high" ? <Badge tone="warning">High risk</Badge> : <Badge tone="outline">Low risk</Badge>}</li>)}</ul>
          </div>
        ) : (
          <div className="space-y-4">
            <Field label="Connector name"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Core banking API" /></Field>
            <Segmented label="Source" value={mode} onChange={setMode} options={[{ value: "url", label: "From URL" }, { value: "spec", label: "Paste spec" }]} />
            {mode === "url" ? <Field label="OpenAPI URL" help="HTTPS only. Private network addresses are blocked."><Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://api.example.co.ke/openapi.json" /></Field>
              : <Field label="OpenAPI document (JSON or YAML)"><Textarea rows={10} className="font-mono text-[12px]" value={spec} onChange={(e) => setSpec(e.target.value)} placeholder='{ "openapi": "3.1.0", … }' /></Field>}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export default function ConnectorsPage() {
  const connectors = useConnectors();
  const credentials = useCredentials();
  const [q, setQ] = useState("");
  const [cat, setCat] = useState("all");
  const [open, setOpen] = useState<Connector | null>(null);
  const [adding, setAdding] = useState<string | null | undefined>(undefined);
  const [generating, setGenerating] = useState(false);
  const all = connectors.data ?? [];
  const cats = useMemo(() => Array.from(new Set(all.map((c) => c.category))).sort(), [all]);
  const list = all.filter((c) => (cat === "all" || c.category === cat) && (!q.trim() || `${c.name} ${c.description} ${c.actions.map((a) => a.name).join(" ")}`.toLowerCase().includes(q.trim().toLowerCase())));
  return (
    <Page>
      <PageHeader title="Connectors" description="The apps your agents and workflows can use. Agents get only the actions you grant, with the credentials you choose."
        actions={<>
          <Can permission="connectors.generate"><Button onClick={() => setGenerating(true)}><Sparkles />Generate from OpenAPI</Button></Can>
          <Can permission="credentials.manage"><Button variant="primary" onClick={() => setAdding(null)}><Plus />Add credential</Button></Can>
        </>} />
      <Tabs defaultValue="catalogue">
        <TabsList><TabsTrigger value="catalogue"><Plug />Apps <span className="tnum text-fg-subtle">{all.length}</span></TabsTrigger><TabsTrigger value="credentials"><KeyRound />Credentials <span className="tnum text-fg-subtle">{credentials.data?.length ?? 0}</span></TabsTrigger></TabsList>
        <TabsContent value="catalogue" className="pt-5">
          <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="sm:w-72"><Input aria-label="Search connectors" placeholder="Search apps and actions" leading={<Search />} value={q} onChange={(e) => setQ(e.target.value)} /></div>
            <div className="flex gap-1 overflow-x-auto pb-1 sm:pb-0">
              {["all", ...cats].map((c) => <button key={c} type="button" aria-pressed={cat === c} onClick={() => setCat(c)} className={cn("h-7 shrink-0 rounded-full border px-3 text-sm", cat === c ? "border-fg bg-fg text-bg" : "border-border bg-surface text-fg-muted hover:text-fg")}>{c === "all" ? "All" : c}</button>)}
            </div>
          </div>
          {connectors.error ? <ErrorState error={connectors.error} onRetry={() => connectors.refetch()} /> : connectors.isLoading ? <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{Array.from({ length: 9 }, (_, i) => <Skeleton key={i} className="h-32 rounded-lg" />)}</div> : list.length === 0 ? <EmptyState icon={<Search />} title="No apps match" /> : (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {list.map((c) => {
                const high = c.actions.filter((a) => a.risk === "high").length;
                const nCreds = (credentials.data ?? []).filter((x) => x.connector === c.key).length;
                return (
                  <button key={c.key} type="button" onClick={() => setOpen(c)} className="flex flex-col rounded-lg border border-border bg-surface p-4 text-left shadow-xs transition-[border,box-shadow] hover:border-border-strong hover:shadow-md">
                    <div className="flex items-center gap-3"><Logo c={c} /><div className="min-w-0 flex-1"><p className="truncate text-sm font-semibold text-fg">{c.name}</p><p className="text-xs text-fg-subtle">{c.category}</p></div>{c.builtin === false && <Badge tone="accent">Custom</Badge>}</div>
                    <p className="mt-3 line-clamp-2 text-sm text-fg-muted">{c.description}</p>
                    <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs text-fg-subtle">
                      <Badge tone="outline">{c.actions.length} {c.actions.length === 1 ? "action" : "actions"}</Badge>
                      {high > 0 && <Badge tone="warning">{high} high risk</Badge>}
                      <span className="ml-auto">{nCreds ? <span className="text-success">{nCreds} connected</span> : c.auth.type === "none" ? (c.auth.accepts?.length ? "Sign-in optional" : "No sign-in needed") : nCreds ? <span className="text-success">{nCreds} connected</span> : AUTH_LABEL[c.auth.type]}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </TabsContent>
        <TabsContent value="credentials" className="pt-5"><Card className="overflow-hidden">{credentials.isLoading ? <div className="p-4"><Skeleton className="h-40" /></div> : <CredentialsTable creds={credentials.data ?? []} connectors={all} />}</Card></TabsContent>
      </Tabs>
      {open && <ConnectorSheet c={open} onClose={() => setOpen(null)} onAddCredential={() => { setAdding(open.key); setOpen(null); }} />}
      {adding !== undefined && <AddCredentialDialog connectors={all} initial={adding ?? undefined} onClose={() => setAdding(undefined)} />}
      {generating && <GenerateDialog onClose={() => setGenerating(false)} />}
    </Page>
  );
}
