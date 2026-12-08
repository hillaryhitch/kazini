"use client";
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, Download, FileUp, ShieldAlert, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { qk } from "@/lib/queries";
import { kes } from "@/lib/format";
import type { AgentCategoryT, ImportedAgent, ImportType } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Segmented } from "@/components/ui/misc";
import { CATEGORY_PALETTES } from "@/components/kz/portrait";
import { cn } from "@/lib/utils";

export interface ImportField { key: string; label: string; placeholder?: string; secret?: boolean; optional?: boolean; target: "source" | "credential"; help?: string }
export type SourceKey = ImportType | "manifest";
export interface SourceDef { type: SourceKey; label: string; hint: string; fields: ImportField[] }

const cred = (key: string, label: string, o: Partial<ImportField> = {}): ImportField => ({ key, label, target: "credential", secret: true, optional: true, ...o });
export const IMPORT_SOURCES: SourceDef[] = [
  { type: "a2a", label: "A2A agent card", hint: "An agent that publishes an Agent2Agent card.", fields: [
    { key: "cardUrl", label: "Agent card URL", target: "source", placeholder: "https://agents.example.com/.well-known/agent-card.json" }, cred("token", "Bearer token", { help: "Only if the agent needs one. It is only ever sent to this address." })] },
  { type: "mcp", label: "MCP server", hint: "One tool of a remote MCP server (Streamable HTTP).", fields: [
    { key: "url", label: "MCP server URL", target: "source", placeholder: "https://mcp.example.com/mcp" }, cred("token", "Bearer token")] },
  { type: "openai", label: "OpenAI-compatible endpoint", hint: "Any server that answers /chat/completions.", fields: [
    { key: "baseUrl", label: "Base URL", target: "source", placeholder: "https://llm.example.com/v1" }, { key: "model", label: "Model name", target: "source", placeholder: "my-agent" }, cred("token", "API key")] },
  { type: "webhook", label: "HTTP webhook", hint: "We POST the task as JSON and use the reply.", fields: [
    { key: "url", label: "Webhook URL", target: "source", placeholder: "https://hooks.example.com/agent" }, cred("token", "Bearer token"), cred("signingSecret", "Signing secret", { help: "Adds an X-Kazini-Signature (HMAC-SHA256) header so you can verify calls." })] },
  { type: "agentcore", label: "AWS Bedrock AgentCore", hint: "An AgentCore runtime in your AWS account.", fields: [
    { key: "agentRuntimeArn", label: "Agent runtime ARN", target: "source", placeholder: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/my_agent-AbC123" },
    cred("accessKeyId", "AWS access key id", { secret: false, optional: false }), cred("secretAccessKey", "AWS secret access key", { optional: false }), cred("sessionToken", "Session token", { help: "Only for temporary credentials." })] },
  { type: "copilot-studio", label: "Microsoft Copilot Studio", hint: "A Copilot Studio agent reached through Direct Line.", fields: [
    cred("tokenEndpoint", "Token endpoint", { secret: false, placeholder: "https://…api.powerplatform.com/powervirtualagents/botsbyschema/…/directline/token", help: "Copilot Studio, Channels, Mobile app. Or give a Direct Line secret instead." }), cred("directLineSecret", "Direct Line secret")] },
  { type: "vertex", label: "Google Vertex AI Agent Engine", hint: "An agent deployed on Vertex AI Agent Engine.", fields: [
    { key: "resource", label: "Resource name", target: "source", placeholder: "projects/my-project/locations/us-central1/reasoningEngines/123" }, cred("serviceAccountJson", "Service account key (JSON)"), cred("accessToken", "Access token", { help: "Alternative to a service account key." })] },
  { type: "agentspace", label: "Google Agentspace (Gemini Enterprise)", hint: "An assistant or agent in your Agentspace app.", fields: [
    { key: "engine", label: "App (engine) name", target: "source", placeholder: "projects/my-project/locations/global/collections/default_collection/engines/my-app" }, { key: "agentId", label: "Agent id", target: "source", optional: true, placeholder: "Leave empty to ask the app's assistant" },
    cred("serviceAccountJson", "Service account key (JSON)"), cred("accessToken", "Access token", { help: "Alternative to a service account key." })] },
  { type: "manifest", label: "Manifest file", hint: "A JSON or YAML file that describes the agent and where it runs.", fields: [] },
];

export const MANIFEST_EXAMPLE = `name: Finance Agent
title: Bookkeeper
summary: Posts and reconciles ledger entries.
skills: [ledger, reconciliation]
hourlyRateKes: 600
risk: high
source:
  type: webhook
  url: https://hooks.example.com/ledger`;

export type ImportValues = Record<string, string>;

/** Pure: check the form before calling the api. */
export function validateImport(type: SourceKey, v: ImportValues): Record<string, string> {
  const errors: Record<string, string> = {};
  const def = IMPORT_SOURCES.find((s) => s.type === type)!;
  if (type === "manifest") { if (!(v.manifest ?? "").trim()) errors.manifest = "Paste or upload the manifest"; return errors; }
  for (const f of def.fields) {
    const val = (v[f.key] ?? "").trim();
    if (!val && !f.optional) errors[f.key] = `Enter the ${f.label.toLowerCase()}`;
    if (val && f.target === "source" && /url$/i.test(f.key)) { try { const u = new URL(val); if (!/^https?:$/.test(u.protocol)) throw new Error(); if (u.username || u.password) errors[f.key] = "Remove the username and password from the address; put secrets in the fields below"; } catch { errors[f.key] = "Enter a full address starting with https://"; } }
  }
  if (type === "copilot-studio" && !(v.tokenEndpoint ?? "").trim() && !(v.directLineSecret ?? "").trim()) errors.tokenEndpoint = "Give the token endpoint or a Direct Line secret";
  if (type === "vertex" && !(v.serviceAccountJson ?? "").trim() && !(v.accessToken ?? "").trim()) errors.serviceAccountJson = "Give a service account key or an access token";
  if (type === "agentspace" && !(v.serviceAccountJson ?? "").trim() && !(v.accessToken ?? "").trim()) errors.serviceAccountJson = "Give a service account key or an access token";
  return errors;
}

/** Pure: the request body the api expects. Empty optional fields are dropped. */
export function buildImportRequest(type: SourceKey, v: ImportValues) {
  const def = IMPORT_SOURCES.find((s) => s.type === type)!;
  const credential = Object.fromEntries(def.fields.filter((f) => f.target === "credential").map((f) => [f.key, (v[f.key] ?? "").trim()]).filter(([, x]) => x));
  if (type === "manifest") return { kind: "manifest" as const, body: { manifest: v.manifest ?? "", ...(Object.keys(credential).length ? { credential } : {}) } };
  const source = { type, ...Object.fromEntries(def.fields.filter((f) => f.target === "source").map((f) => [f.key, (v[f.key] ?? "").trim()]).filter(([, x]) => x)) };
  return { kind: "source" as const, body: { source, ...(Object.keys(credential).length ? { credential } : {}) } };
}

const STEPS = ["Source", "Test", "Details", "Publish"] as const;
type Step = 0 | 1 | 2 | 3;
const stepFor = (a: ImportedAgent | null): Step => !a ? 0 : !a.source?.test?.ok ? 1 : 2;
const RISK_LABEL = { high: "Ask an admin to approve each run", low: "Run without asking" } as const;

export function ImportAgentDialog({ resume, onClose }: { resume?: ImportedAgent | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<ImportedAgent | null>(resume ?? null);
  const [step, setStep] = useState<Step>(stepFor(resume ?? null));
  const [type, setType] = useState<SourceKey>("a2a");
  const [values, setValues] = useState<ImportValues>({});
  const [touched, setTouched] = useState(false);
  const def = IMPORT_SOURCES.find((s) => s.type === type)!;
  const errors = validateImport(type, values);
  const refresh = () => { void qc.invalidateQueries({ queryKey: qk.catalog() }); void qc.invalidateQueries({ queryKey: ["imports"] }); };

  const create = useMutation({
    mutationFn: () => { const r = buildImportRequest(type, values); return r.kind === "manifest" ? api.imports.manifest(r.body) : api.imports.create(r.body); },
    onSuccess: (a) => { setDraft(a); setStep(1); setDetails(initialDetails(a)); refresh(); },
    onError: (e: Error) => toast.error("Couldn't import that agent", { description: e.message }),
  });
  const test = useMutation({
    mutationFn: () => api.imports.test(draft!.id),
    onSuccess: (t) => { setDraft((d) => d && d.source ? { ...d, source: { ...d.source, test: t } } : d); setDetails((x) => ({ ...x, name: x.name || t.described?.name || "", skills: x.skills || (t.described?.skills ?? []).join(", ") })); refresh(); },
    onError: (e: Error) => toast.error("Test failed", { description: e.message }),
  });
  useEffect(() => { if (step === 1 && draft && !draft.source?.test && !test.isPending && !test.isError) test.mutate(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [step, draft?.id]);

  const [details, setDetails] = useState(() => initialDetails(resume ?? null));
  const detailErrors = useMemo(() => {
    const e: Record<string, string> = {};
    if (details.name.trim().length < 2) e.name = "Give the agent a name";
    if (details.title.trim().length < 2) e.title = "Give it a role, e.g. Collections follow-up";
    if (!(Number(details.rate) >= 0) || details.rate === "") e.rate = "Enter an hourly rate (0 or more)";
    if (draft?.source?.type === "mcp" && !details.toolName) e.toolName = "Choose the tool this agent calls";
    return e;
  }, [details, draft]);
  const save = useMutation({
    mutationFn: () => api.imports.update(draft!.id, {
      name: details.name.trim(), title: details.title.trim(), summary: details.summary.trim(), skills: details.skills.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 40),
      hourlyRateKes: Number(details.rate), risk: details.risk, dataAccess: details.memory ? ["memory"] : [], category: details.category,
      ...(draft!.source?.type === "mcp" ? { source: { type: "mcp", ...draft!.source.config, toolName: details.toolName } } : {}),
    }),
    onSuccess: async (a) => {
      // Changing the MCP tool resets the test: run it again so the agent can be published.
      if (a.source && !a.source.test?.ok) { const t = await api.imports.test(a.id); a = { ...a, source: { ...a.source, test: t } }; }
      setDraft(a); setStep(3); refresh();
    },
    onError: (e: Error) => toast.error("Couldn't save", { description: e.message }),
  });
  const publish = useMutation({
    mutationFn: () => api.imports.publish(draft!.id),
    onSuccess: (a) => { toast.success(`${a.name} is listed for hire`, { description: "Evaluation is pending. Until it is run the agent shows no score." }); refresh(); onClose(); },
    onError: (e: Error) => toast.error("Couldn't publish", { description: e.message }),
  });

  const tools = ((draft?.source?.test?.described?.details?.tools as Array<{ name: string; description?: string }> | undefined) ?? []);
  const t = draft?.source?.test;
  const readFile = (f: File | undefined) => { if (!f) return; if (f.size > 100_000) { toast.error("That file is too large for a manifest"); return; } void f.text().then((txt) => setValues((x) => ({ ...x, manifest: txt }))); };

  const footer = step === 0 ? <><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={create.isPending} onClick={() => { setTouched(true); if (!Object.keys(errors).length) create.mutate(); }}>Import and test</Button></>
    : step === 1 ? <><Button onClick={() => { setStep(0); setDraft(null); }}>Back</Button><Button loading={test.isPending} onClick={() => test.mutate()}>Test again</Button><Button variant="primary" disabled={!t?.ok} onClick={() => setStep(2)}>Continue</Button></>
    : step === 2 ? <><Button onClick={() => setStep(1)}>Back</Button><Button variant="primary" loading={save.isPending} onClick={() => { setTouched(true); if (!Object.keys(detailErrors).length) save.mutate(); }}>Save and continue</Button></>
    : <><Button onClick={() => setStep(2)}>Back</Button><Button variant="primary" loading={publish.isPending} disabled={!draft?.source?.test?.ok} onClick={() => publish.mutate()}>Publish to the catalogue</Button></>;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="lg" title="Import an agent" description="Bring in an agent built elsewhere. It is listed for hire here and runs through Kazini's budgets, approvals and agent trail." footer={footer}>
        <ol className="mb-4 flex items-center gap-1 text-xs" aria-label="Progress">
          {STEPS.map((s, i) => (
            <li key={s} aria-current={i === step ? "step" : undefined} className={cn("flex items-center gap-1.5 rounded-full border px-2.5 py-1", i === step ? "border-fg bg-fg text-bg" : i < step ? "border-border text-fg-muted" : "border-border-subtle text-fg-subtle")}>
              <span className="tnum">{i + 1}</span>{s}
            </li>
          ))}
        </ol>

        {step === 0 && (
          <form className="space-y-4" autoComplete="off" onSubmit={(e) => { e.preventDefault(); setTouched(true); if (!Object.keys(errors).length) create.mutate(); }}>
            <Field label="Where is it from?" help={def.hint}>
              <Select value={type} onValueChange={(v) => { setType(v as SourceKey); setValues({}); setTouched(false); }} options={IMPORT_SOURCES.map((s) => ({ value: s.type, label: s.label }))} />
            </Field>
            {type === "manifest" ? (
              <Field label="Manifest (JSON or YAML)" error={touched ? errors.manifest : undefined} help="Describes the agent (name, role, skills, rate, risk) and its source. Secrets can be added after import.">
                <div className="space-y-2">
                  <Textarea rows={9} spellCheck={false} className="font-mono text-[12px]" placeholder={MANIFEST_EXAMPLE} value={values.manifest ?? ""} onChange={(e) => setValues({ manifest: e.target.value })} />
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-sm text-accent-text hover:underline"><FileUp className="size-3.5" />Upload a file<input type="file" accept=".json,.yaml,.yml,application/json,text/yaml" className="sr-only" onChange={(e) => readFile(e.target.files?.[0])} /></label>
                </div>
              </Field>
            ) : def.fields.map((f) => (
              <Field key={`${type}-${f.key}`} label={f.label} optional={f.optional} help={f.help} error={touched ? errors[f.key] : undefined}>
                <Input type={f.secret ? "password" : "text"} autoComplete={f.secret ? "new-password" : "off"} spellCheck={false} placeholder={f.placeholder} className={f.secret ? "font-mono" : undefined} value={values[f.key] ?? ""} onChange={(e) => setValues((x) => ({ ...x, [f.key]: e.target.value }))} />
              </Field>
            ))}
            <p className="flex items-start gap-2 rounded-md border border-border bg-surface-2/60 px-3 py-2 text-xs text-fg-subtle"><ShieldAlert className="mt-0.5 size-3.5 shrink-0" />Imported agents are untrusted: their replies are checked before use, secrets are kept in the encrypted vault and only sent to this agent&apos;s address, and they get no memory access unless you grant it.</p>
          </form>
        )}

        {step === 1 && (
          <div className="space-y-3" aria-live="polite">
            {test.isPending || !t ? <p className="text-sm text-fg-muted">Calling the agent to check it answers…</p>
              : t.ok ? (
                <div className="rounded-md border border-success/30 bg-success-soft px-3 py-3 text-sm">
                  <p className="flex items-center gap-2 font-medium text-fg"><CheckCircle2 className="size-4 text-success" />Connected: {t.described?.name}</p>
                  {t.described?.description && <p className="mt-1 text-fg-muted">{t.described.description}</p>}
                  {t.described && t.described.skills.length > 0 && <p className="mt-2 flex flex-wrap gap-1.5">{t.described.skills.slice(0, 10).map((s) => <span key={s} className="rounded-[5px] bg-surface px-1.5 py-0.5 text-xs text-fg-muted">{s}</span>)}</p>}
                </div>
              ) : (
                <div role="alert" className="rounded-md border border-danger/30 bg-danger-soft px-3 py-3 text-sm"><p className="flex items-center gap-2 font-medium text-fg"><AlertTriangle className="size-4 text-danger" />The test failed</p><p className="mt-1 text-fg-muted">{t.error}</p><p className="mt-2 text-xs text-fg-subtle">Check the address and secrets, then test again. Go back to change them.</p></div>
              )}
          </div>
        )}

        {step === 2 && (
          <form className="space-y-4" autoComplete="off" onSubmit={(e) => { e.preventDefault(); setTouched(true); if (!Object.keys(detailErrors).length) save.mutate(); }}>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Name" error={touched ? detailErrors.name : undefined}><Input value={details.name} onChange={(e) => setDetails({ ...details, name: e.target.value })} placeholder="e.g. Finance Pro" /></Field>
              <Field label="Role" error={touched ? detailErrors.title : undefined}><Input value={details.title} onChange={(e) => setDetails({ ...details, title: e.target.value })} placeholder="e.g. Collections follow-up" /></Field>
            </div>
            <Field label="Summary" optional><Textarea rows={2} value={details.summary} onChange={(e) => setDetails({ ...details, summary: e.target.value })} placeholder="What it is good at, in a sentence or two." /></Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Skills" help="Comma separated."><Input value={details.skills} onChange={(e) => setDetails({ ...details, skills: e.target.value })} placeholder="invoices, reconciliation" /></Field>
              <Field label="Hourly rate (KES)" error={touched ? detailErrors.rate : undefined} help="Billed per minute of active work."><Input type="number" min={0} inputMode="decimal" value={details.rate} onChange={(e) => setDetails({ ...details, rate: e.target.value })} /></Field>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Category"><Select value={details.category} onValueChange={(v) => setDetails({ ...details, category: v as AgentCategoryT })} options={(Object.keys(CATEGORY_PALETTES) as AgentCategoryT[]).map((c) => ({ value: c, label: CATEGORY_PALETTES[c].label }))} /></Field>
              {draft?.source?.type === "mcp" && <Field label="Tool to call" error={touched ? detailErrors.toolName : undefined}><Select value={details.toolName} onValueChange={(v) => setDetails({ ...details, toolName: v })} placeholder="Choose a tool" options={tools.map((x) => ({ value: x.name, label: x.name, hint: x.description }))} /></Field>}
            </div>
            <Field label="Risk" help="High-risk agents pause for an admin's approval before anything is sent to them.">
              <Segmented label="Risk" value={details.risk} onChange={(v) => setDetails({ ...details, risk: v })} options={[{ value: "high", label: RISK_LABEL.high }, { value: "low", label: RISK_LABEL.low }]} className="h-auto flex-wrap" />
            </Field>
            <label className="flex items-start gap-2 rounded-md border border-border px-3 py-2 text-sm text-fg-muted">
              <input type="checkbox" className="mt-0.5 accent-[var(--accent)]" checked={details.memory} onChange={(e) => setDetails({ ...details, memory: e.target.checked })} />
              <span><span className="font-medium text-fg">Let it see the organisation&apos;s memory</span><br /><span className="text-xs text-fg-subtle">Off by default. When on, notes retrieved for each task are sent along with it. Its replies are never written to memory either way.</span></span>
            </label>
          </form>
        )}

        {step === 3 && draft && (
          <div className="space-y-3 text-sm">
            <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1.5 rounded-md border border-border bg-surface-2/50 p-3">
              <dt className="text-fg-subtle">Agent</dt><dd className="font-medium text-fg">{draft.name} <span className="font-normal text-fg-subtle">· {draft.title}</span></dd>
              <dt className="text-fg-subtle">Source</dt><dd>{IMPORT_SOURCES.find((s) => s.type === draft.source?.type)?.label} {draft.source?.host && <span className="text-fg-subtle">· {draft.source.host}</span>}</dd>
              <dt className="text-fg-subtle">Rate</dt><dd className="tnum">{kes(draft.hourlyRateKes)} / hour</dd>
              <dt className="text-fg-subtle">Runs</dt><dd>{RISK_LABEL[draft.risk]}</dd>
              <dt className="text-fg-subtle">Memory</dt><dd>{draft.dataAccess.includes("memory") ? "Can see retrieved memory" : "No access"}</dd>
              <dt className="text-fg-subtle">Evaluation</dt><dd><Badge tone="warning">Pending</Badge></dd>
            </dl>
            <p className="text-fg-muted">Once published it appears under Hire talent with an Imported tag and no score. Every run goes through the same budget, approval and trail checks as a native agent, and its replies are screened.</p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function initialDetails(a: ImportedAgent | null) {
  return {
    name: a && !/^Imported /.test(a.name) ? a.name : a?.source?.test?.described?.name ?? "", title: a && a.title !== "Imported agent" ? a.title : "", summary: a?.summary ?? "",
    skills: (a?.skills.length ? a.skills : a?.source?.test?.described?.skills ?? []).join(", "), rate: String(a?.hourlyRateKes ?? 0), risk: (a?.risk ?? "high") as "low" | "high",
    memory: a?.dataAccess.includes("memory") ?? false, category: (a?.category ?? "operations") as AgentCategoryT, toolName: String(a?.source?.config.toolName ?? ""),
  };
}

/** Admin list of imported agents (drafts first): continue, unpublish, delete. */
export function ImportedAgentsPanel() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["imports"], queryFn: () => api.imports.list() });
  const [editing, setEditing] = useState<ImportedAgent | null>(null);
  const done = () => { void qc.invalidateQueries({ queryKey: ["imports"] }); void qc.invalidateQueries({ queryKey: qk.catalog() }); };
  const unpublish = useMutation({ mutationFn: (id: string) => api.imports.unpublish(id), onSuccess: () => { toast.success("Removed from the catalogue"); done(); }, onError: (e: Error) => toast.error(e.message) });
  const remove = useMutation({ mutationFn: (id: string) => api.imports.remove(id), onSuccess: () => { toast.success("Deleted"); done(); }, onError: (e: Error) => toast.error("Couldn't delete", { description: e.message }) });
  const items = q.data ?? [];
  if (!items.length) return null;
  return (
    <section className="mb-5 rounded-lg border border-border bg-surface" aria-label="Imported agents">
      <h2 className="border-b border-border px-4 py-2.5 text-sm font-semibold text-fg">Imported agents <span className="font-normal text-fg-subtle">· {items.length}</span></h2>
      <ul className="divide-y divide-border-subtle">
        {items.map((a) => (
          <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
            <span className="font-medium text-fg">{a.name}</span>
            <span className="text-fg-subtle">{IMPORT_SOURCES.find((s) => s.type === a.source?.type)?.label}{a.source?.host ? ` · ${a.source.host}` : ""}</span>
            <Badge tone={a.published ? "success" : "neutral"}>{a.published ? "Published" : a.source?.test?.ok ? "Ready to publish" : "Draft"}</Badge>
            <span className="ml-auto flex items-center gap-1">
              {!a.published && <Button size="sm" onClick={() => setEditing(a)}>Continue</Button>}
              {a.published && <Button size="sm" variant="ghost" loading={unpublish.isPending} onClick={() => unpublish.mutate(a.id)}>Unpublish</Button>}
              {a.hires === 0 && <Button size="icon-sm" variant="ghost" aria-label={`Delete ${a.name}`} onClick={() => remove.mutate(a.id)}><Trash2 /></Button>}
            </span>
          </li>
        ))}
      </ul>
      {editing && <ImportAgentDialog resume={editing} onClose={() => { setEditing(null); done(); }} />}
    </section>
  );
}

export function ImportAgentButton() {
  const [open, setOpen] = useState(false);
  return (<><Button onClick={() => setOpen(true)}><Download />Import agent</Button>{open && <ImportAgentDialog onClose={() => setOpen(false)} />}</>);
}
