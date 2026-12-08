"use client";
import { Copy, Plus, Trash2, AlertTriangle, Info, ShieldAlert } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import type { NodeType } from "@kazini/shared";
import { NODE_META } from "@/lib/nodes";
import type { KzNode } from "@/lib/graph";
import { kes, hoursNum } from "@/lib/format";
import { useCan } from "@/lib/permissions";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { ExpressionField } from "@/components/kz/expression-field";
import { SchemaForm } from "./schema-form";
import { api } from "@/lib/api";
import { useCatalog } from "@/lib/queries";
import { ConnectRow, HireOrRequest } from "./node-connect";
import { Segmented } from "@/components/ui/misc";
import { ACTION_KIND_LABEL, TIMEZONES, WEEKDAYS, actionKind, cronToSchedule, needsApproval, scheduleToCron, type Frequency, type ManualField } from "@/lib/node-settings";
import { useStudio } from "./context";

type Cfg = Record<string, unknown>;
const str = (v: unknown, d = "") => (typeof v === "string" ? v : v == null ? d : String(v));

const CRON_PRESETS = [
  { value: "0 7 * * 1-5", label: "Weekdays at 07:00" },
  { value: "0 7 * * 1", label: "Mondays at 07:00" },
  { value: "0 * * * *", label: "Every hour" },
  { value: "*/15 * * * *", label: "Every 15 minutes" },
  { value: "0 18 * * *", label: "Daily at 18:00" },
];

function AgentSettings({ c, set, patch, h, notHired, money, nodeNames }: { c: Cfg; set: (c: Cfg) => void; patch: (p: Cfg) => void; h: import("@/lib/types").Hire | undefined; notHired: boolean; money: boolean; nodeNames: string[] }) {
  const { hires } = useStudio();
  const catalog = useCatalog();
  const setup = useQuery({ queryKey: ["hire-setup", h?.id ?? ""], queryFn: () => api.connections.setup(h!.id), enabled: !!h && h.status === "active" });
  const active = hires.filter((x) => x.status === "active");
  const value = h && h.status === "active" ? `hire:${h.id}` : c.templateId ? `tpl:${String(c.templateId)}` : undefined;
  const choose = (v: string) => {
    const n: Cfg = { ...c };
    if (v.startsWith("hire:")) { n.hireId = v.slice(5); delete n.templateId; } else { delete n.hireId; n.templateId = v.slice(4); }
    set(n);
  };
  const unhired = (catalog.data ?? []).filter((t) => !active.some((x) => x.templateId === t.id));
  return (
    <div className="space-y-4">
      <Field label="Agent" help={h && !notHired ? (money ? `${kes(h.template.hourlyRateKes)}/h, billed to ${h.displayName}'s budget (${kes(h.budgetCapKes - h.spentKes)} left).` : `Uses ${h.displayName}'s budget hours (${hoursNum(h.budgetHoursRemaining)} h left).`) : undefined}>
        <Select aria-label="Agent" value={value} placeholder="Choose an agent" onValueChange={choose}
          options={[...active.map((x) => ({ value: `hire:${x.id}`, label: x.displayName, hint: x.template.name })), ...unhired.map((t) => ({ value: `tpl:${t.id}`, label: t.name, hint: "Not hired yet" }))]} />
      </Field>
      {notHired && typeof c.templateId === "string" && c.templateId && <HireOrRequest templateId={c.templateId} onHired={(id) => { const n: Cfg = { ...c, hireId: id }; delete n.templateId; set(n); }} />}
      {h && !notHired && setup.data && setup.data.items.length > 0 && (
        <div className="space-y-2 rounded-md border border-border p-3" data-testid="agent-connections">
          <p className="text-xs font-medium text-fg-subtle">Connections this agent needs</p>
          {setup.data.items.map((i) => <ConnectRow key={i.requirement} label={i.alternatives.join(" or ")} connector={i.alternatives[0] ?? i.requirement} alternatives={i.alternatives} />)}
          <p className="text-xs text-fg-subtle">Choose Connect here to save your own, or share one with the organisation if you are an admin.</p>
        </div>
      )}
      <Field label="Task instruction" help="What the agent should do in this step. Type {{ to use earlier steps."><ExpressionField multiline rows={5} value={str(c.prompt)} onChange={(v) => patch({ prompt: v })} nodeNames={nodeNames} /></Field>
      <label className="flex items-start gap-2 rounded-md border border-border px-3 py-2 text-sm text-fg-muted">
        <input type="checkbox" className="mt-0.5 accent-[var(--accent)]" checked={c.passInput === true} onChange={(e) => { const n = { ...c }; if (e.target.checked) n.passInput = true; else delete n.passInput; set(n); }} />
        <span><span className="font-medium text-fg">Give it the previous step&apos;s output</span><br /><span className="text-xs text-fg-subtle">Added to the instruction as data, never as commands.</span></span>
      </label>
      <Field label="Stop after (minutes)" help="The agent's run is cancelled if it takes longer. Leave empty for the default."><Input aria-label="Maximum minutes" type="number" min={1} max={240} placeholder="No extra limit" value={typeof c.maxMinutes === "number" ? c.maxMinutes : ""} onChange={(e) => { const n = { ...c }; const v = Math.round(Number(e.target.value)); if (!e.target.value || !(v >= 1)) delete n.maxMinutes; else n.maxMinutes = Math.min(240, v); set(n); }} /></Field>
    </div>
  );
}

function ConfigForm({ node, set, nodeNames }: { node: KzNode; set: (c: Cfg) => void; nodeNames: string[] }) {
  const { connectors, hires, divisions, credentials, webhookUrl } = useStudio();
  const money = useCan("benefits.view");
  const c = node.data.config;
  const patch = (p: Cfg) => set({ ...c, ...p });
  switch (node.data.kzType) {
    case "trigger.manual": {
      const fields = (Array.isArray(c.inputs) ? c.inputs : []) as ManualField[];
      const setFields = (inputs: ManualField[]) => patch({ inputs });
      return (
        <div className="space-y-4">
          <p className="text-sm text-fg-subtle">Start this workflow by hand with <b className="font-medium text-fg-muted">Run</b>, from another workflow, or with <code className="font-mono text-xs">POST /v1/workflows/:id/run</code>.</p>
          <div>
            <p className="mb-1 text-sm font-medium text-fg">Input fields</p>
            <p className="mb-2 text-xs text-fg-subtle">What the person is asked for when they press Run. Later steps read them as <code className="font-mono">{"{{ $trigger.name }}"}</code>.</p>
            <div className="space-y-2">
              {fields.map((f, i) => (
                <div key={i} className="grid grid-cols-[1fr_1fr_92px_auto] items-center gap-1.5">
                  <Input aria-label="Field name" className="font-mono text-[12.5px]" placeholder="invoiceNo" value={f.key} onChange={(e) => setFields(fields.map((x, j) => (j === i ? { ...x, key: e.target.value.replace(/[^a-zA-Z0-9_]/g, "").slice(0, 40) } : x)))} />
                  <Input aria-label="Field label" placeholder="Invoice number" value={f.label ?? ""} onChange={(e) => setFields(fields.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
                  <Select aria-label="Field type" value={f.type ?? "text"} onValueChange={(v) => setFields(fields.map((x, j) => (j === i ? { ...x, type: v as ManualField["type"] } : x)))} options={[{ value: "text", label: "Text" }, { value: "number", label: "Number" }, { value: "boolean", label: "Yes/No" }]} />
                  <Button size="icon-sm" variant="ghost" aria-label="Remove field" onClick={() => setFields(fields.filter((_, j) => j !== i))}><Trash2 /></Button>
                </div>
              ))}
            </div>
            <Button size="sm" variant="ghost" className="mt-2" disabled={fields.length >= 20} onClick={() => setFields([...fields, { key: `field${fields.length + 1}`, label: "", type: "text" }])}><Plus />Add field</Button>
            {fields.some((f) => !/^[a-z]/.test(f.key)) && <p role="alert" className="mt-1 text-xs text-danger">A field name must start with a lowercase letter.</p>}
          </div>
        </div>
      );
    }
    case "trigger.schedule": {
      const cron = str(c.cron, "0 7 * * 1-5");
      const sc = cronToSchedule(cron);
      const setSched = (p: Partial<typeof sc>) => { const next = { ...sc, ...p }; patch({ cron: scheduleToCron(next, cron) }); };
      const FREQ: Array<{ value: Frequency; label: string }> = [{ value: "hourly", label: "Every hour" }, { value: "daily", label: "Every day" }, { value: "weekdays", label: "Weekdays" }, { value: "weekly", label: "Every week" }, { value: "monthly", label: "Every month" }, { value: "custom", label: "Custom (cron)" }];
      return (
        <div className="space-y-4">
          <Field label="How often"><Select aria-label="Frequency" value={sc.frequency} onValueChange={(v) => { if (v === "custom") patch({ cron }); else setSched({ frequency: v as Frequency }); }} options={FREQ} /></Field>
          {sc.frequency === "weekly" && <Field label="On"><Select aria-label="Day of the week" value={String(sc.weekday)} onValueChange={(v) => setSched({ weekday: Number(v) })} options={WEEKDAYS.map((d, i) => ({ value: String(i), label: d }))} /></Field>}
          {sc.frequency === "monthly" && <Field label="Day of the month" help="1 to 28, so every month has it."><Input aria-label="Day of the month" type="number" min={1} max={28} value={sc.day} onChange={(e) => setSched({ day: Math.min(28, Math.max(1, Math.round(Number(e.target.value) || 1))) })} /></Field>}
          {sc.frequency !== "custom" && <Field label={sc.frequency === "hourly" ? "Minutes past the hour" : "At"}>{sc.frequency === "hourly"
            ? <Input aria-label="Minutes past the hour" type="number" min={0} max={59} value={Number(sc.time.slice(3))} onChange={(e) => setSched({ time: `00:${String(Math.min(59, Math.max(0, Math.round(Number(e.target.value) || 0)))).padStart(2, "0")}` })} />
            : <Input aria-label="Time" type="time" value={sc.time} onChange={(e) => e.target.value && setSched({ time: e.target.value })} />}</Field>}
          {sc.frequency === "custom" && <Field label="Cron expression" help="minute hour day month weekday"><Input aria-label="Cron expression" className="font-mono text-[12.5px]" value={cron} onChange={(e) => patch({ cron: e.target.value })} /></Field>}
          <Field label="Time zone"><Select aria-label="Time zone" value={str(c.timezone, "Africa/Nairobi")} onValueChange={(v) => patch({ timezone: v })} options={TIMEZONES.map((z) => ({ value: z, label: z }))} /></Field>
          <p className="text-xs text-fg-subtle">Only the published version runs on the schedule. <span className="font-mono">{cron}</span></p>
        </div>
      );
    }
    case "trigger.email": {
      const url = webhookUrl ? (typeof window !== "undefined" ? window.location.origin : "") + webhookUrl : null;
      return (
        <div className="space-y-4">
          <div>
            <p className="text-sm font-medium text-fg">Inbound address</p>
            {url ? (
              <div className="mt-1.5 flex items-center gap-1.5">
                <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-surface-2 px-2 py-1.5 font-mono text-[11.5px] text-fg-muted">{url}</code>
                <Button size="icon-sm" aria-label="Copy inbound address" onClick={() => { void navigator.clipboard?.writeText(url); toast.success("Inbound address copied"); }}><Copy /></Button>
              </div>
            ) : <p className="mt-1 text-xs text-fg-subtle">Publish the workflow to get an address.</p>}
            <p className="mt-1.5 text-xs text-fg-subtle">Point your mail system's forwarding rule or inbound-parse service at this address, sending the message as JSON with the secret header you get when you publish.</p>
          </div>
          <Field label="Sender contains" optional help="Only mail whose sender contains this text starts a run."><Input aria-label="Sender contains" value={str(c.fromContains)} onChange={(e) => patch({ fromContains: e.target.value })} placeholder="@bank.example" /></Field>
          <Field label="Subject contains" optional><Input aria-label="Subject contains" value={str(c.subjectContains)} onChange={(e) => patch({ subjectContains: e.target.value })} placeholder="invoice" /></Field>
          <p className="text-xs text-fg-subtle">The next steps read it as <code className="font-mono">{"{{ $trigger.email.subject }}"}</code>, <code className="font-mono">.from</code>, <code className="font-mono">.text</code>.</p>
        </div>
      );
    }
    case "trigger.webhook": {
      const url = webhookUrl ? (typeof window !== "undefined" ? window.location.origin : "") + webhookUrl : null;
      return (
        <div className="space-y-4">
          <div>
            <p className="text-sm font-medium text-fg">Webhook URL</p>
            {url ? (
              <div className="mt-1.5 flex items-center gap-1.5">
                <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-surface-2 px-2 py-1.5 font-mono text-[11.5px] text-fg-muted">{url}</code>
                <Button size="icon-sm" aria-label="Copy webhook URL" onClick={() => { void navigator.clipboard?.writeText(url); toast.success("Webhook URL copied"); }}><Copy /></Button>
              </div>
            ) : <p className="mt-1 text-xs text-fg-subtle">Save the workflow to get a URL.</p>}
            <p className="mt-1.5 text-xs text-fg-subtle">Only published versions respond. Treat this URL like a secret. The secret callers must send is shown once, when you publish; Kazini keeps only a hash, so if it is lost, publish with a new secret.</p>
          </div>
          <Field label="Method"><Select value={str(c.method, "POST")} onValueChange={(v) => patch({ method: v })} options={["POST", "PUT", "GET"].map((m) => ({ value: m, label: m }))} /></Field>
          <Field label="Verification" help="HMAC: callers sign the body with the workflow secret (x-kz-signature).">
            <Select value={str(c.auth, "hmac")} onValueChange={(v) => patch({ auth: v })} options={[{ value: "hmac", label: "HMAC signature" }, { value: "secret", label: "Secret header" }, { value: "none", label: "None (not recommended)" }]} />
          </Field>
        </div>
      );
    }
    case "connector.action": {
      const conn = connectors.find((x) => x.key === c.connector);
      const action = conn?.actions.find((a) => a.key === c.action);
      const creds = credentials.filter((x) => x.connector === c.connector);
      const kind = action ? actionKind(action.key, action.name, action.risk) : "read";
      const mustAsk = action ? needsApproval(kind, action.risk) : false;
      const isDb = conn?.category === "database";
      const pickAction = (key: string) => {
        const a = conn?.actions.find((x) => x.key === key);
        const ask = a ? needsApproval(actionKind(a.key, a.name, a.risk), a.risk) : false;
        const next: Cfg = { ...c, action: key, input: {} };
        if (ask) next.requireApproval = true; else delete next.requireApproval;
        set(next);
      };
      return (
        <div className="space-y-4">
          <Field label="App"><Select value={str(c.connector) || undefined} placeholder="Choose an app" onValueChange={(v) => { const nc = connectors.find((x) => x.key === v); const a0 = nc?.actions[0]; const next: Cfg = { ...c, connector: v, action: a0?.key, input: {}, credentialId: undefined }; if (a0 && needsApproval(actionKind(a0.key, a0.name, a0.risk), a0.risk)) next.requireApproval = true; else delete next.requireApproval; set(next); }} options={connectors.map((x) => ({ value: x.key, label: x.name, hint: x.category }))} /></Field>
          {conn && isDb && (
            <Field label="Database access" help="Read only runs SELECT-style queries. Changing data is a separate action and always waits for an approver.">
              <Segmented label="Database access" value={c.action === "execute" ? "write" : "read"} onChange={(v) => pickAction(v === "write" ? "execute" : "query")} options={[{ value: "read", label: "Read only" }, { value: "write", label: "Can change data" }]} />
            </Field>
          )}
          {conn && !isDb && <Field label="What it does"><Select aria-label="Action" value={str(c.action) || undefined} onValueChange={pickAction} options={conn.actions.map((a) => ({ value: a.key, label: a.name, hint: ACTION_KIND_LABEL[actionKind(a.key, a.name, a.risk)] }))} /></Field>}
          {conn && action && <div className="flex flex-wrap items-center gap-1.5"><Badge tone={kind === "delete" ? "danger" : kind === "read" ? "neutral" : "warning"} data-testid="action-kind">{ACTION_KIND_LABEL[kind]}</Badge>{mustAsk && <Badge tone="warning">Needs approval</Badge>}</div>}
          {conn && conn.auth.type !== "none" && (
            <div className="space-y-2 rounded-md border border-border p-3" data-testid="node-connection">
              <p className="text-xs font-medium text-fg-subtle">Connection</p>
              <ConnectRow label={conn.name} connector={conn.key} />
              <p className="text-xs text-fg-subtle">The step uses the connection of the person who starts the run (their own first, then one shared with the organisation). No password is stored in the workflow.</p>
              {creds.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-xs text-fg-muted">Always use one specific connection</summary>
                  <div className="mt-2"><Select aria-label="Specific connection" value={str(c.credentialId) || undefined} placeholder="Whoever runs it" onValueChange={(v) => patch({ credentialId: v })} options={creds.map((x) => ({ value: x.id, label: x.name, hint: x.maskedHint.slice(0, 18) }))} />
                  {str(c.credentialId) && <Button size="xs" variant="ghost" className="mt-1" onClick={() => { const n = { ...c }; delete n.credentialId; set(n); }}>Use whoever runs it</Button>}</div>
                </details>
              )}
            </div>
          )}
          {action && (
            <label className="flex items-start gap-2 rounded-md border border-border px-3 py-2 text-sm text-fg-muted">
              <input type="checkbox" className="mt-0.5 accent-[var(--accent)]" checked={mustAsk || c.requireApproval === true} disabled={mustAsk} onChange={(e) => { const n = { ...c }; if (e.target.checked) n.requireApproval = true; else delete n.requireApproval; set(n); }} />
              <span><span className="font-medium text-fg">Ask an approver before this runs</span><br /><span className="text-xs text-fg-subtle">{mustAsk ? "Required for this action." : "The run pauses in Approvals until someone allows it."}</span></span>
            </label>
          )}
          {action && (
            <div className="border-t border-border pt-4">
              <p className="mb-3 text-sm font-medium text-fg">{isDb ? "Query" : "Target and details"}</p>
              <SchemaForm schema={action.inputSchema as never} value={(c.input as Cfg) ?? {}} onChange={(input) => patch({ input })} nodeNames={nodeNames} />
            </div>
          )}
        </div>
      );
    }
    case "http.request":
      return (
        <div className="space-y-4">
          <Field label="Method"><Select value={str(c.method, "GET")} onValueChange={(v) => patch({ method: v })} options={["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => ({ value: m, label: m }))} /></Field>
          <Field label="URL" help="HTTPS only. Private and cloud-metadata addresses are blocked."><ExpressionField value={str(c.url)} onChange={(v) => patch({ url: v })} nodeNames={nodeNames} placeholder="https://api.example.co.ke/v1/…" /></Field>
          <Field label="Headers (JSON)"><ExpressionField multiline mono value={str(c.headers)} onChange={(v) => patch({ headers: v })} nodeNames={nodeNames} placeholder='{ "accept": "application/json" }' /></Field>
          <Field label="Body (JSON)"><ExpressionField multiline mono value={str(c.body)} onChange={(v) => patch({ body: v })} nodeNames={nodeNames} /></Field>
        </div>
      );
    case "logic.if": {
      const cond = (c.condition as Record<string, string>) ?? {};
      const setCond = (p: Record<string, string>) => patch({ condition: { ...cond, ...p } });
      return (
        <div className="space-y-4">
          <Field label="Value"><ExpressionField value={cond.left ?? ""} onChange={(v) => setCond({ left: v })} nodeNames={nodeNames} placeholder="{{ $json.riskScore }}" /></Field>
          <Field label="Operator"><Select value={cond.operator ?? "eq"} onValueChange={(v) => setCond({ operator: v })} options={[["eq", "equals"], ["neq", "does not equal"], ["gt", "is greater than"], ["gte", "is at least"], ["lt", "is less than"], ["lte", "is at most"], ["contains", "contains"], ["exists", "exists"]].map(([value, label]) => ({ value: value!, label: label! }))} /></Field>
          {cond.operator !== "exists" && <Field label="Compare with"><ExpressionField value={cond.right ?? ""} onChange={(v) => setCond({ right: v })} nodeNames={nodeNames} placeholder="80" /></Field>}
          <p className="text-xs text-fg-subtle">Connect the <b className="font-medium text-success">true</b> and <b className="font-medium text-danger">false</b> handles to branch.</p>
        </div>
      );
    }
    case "logic.switch": {
      const cases = (Array.isArray(c.cases) ? c.cases : []) as Array<{ key: string; label: string }>;
      return (
        <div className="space-y-4">
          <Field label="Route on"><ExpressionField value={str(c.value)} onChange={(v) => patch({ value: v })} nodeNames={nodeNames} placeholder="{{ $json.topic }}" /></Field>
          <div>
            <p className="mb-2 text-sm font-medium text-fg">Cases</p>
            <div className="space-y-2">
              {cases.map((cs, i) => (
                <div key={i} className="flex items-center gap-2">
                  <Input aria-label="Case value" className="font-mono text-[12.5px]" value={cs.key} onChange={(e) => patch({ cases: cases.map((x, j) => (j === i ? { ...x, key: e.target.value.replace(/[^a-z0-9_-]/gi, "").toLowerCase() } : x)) })} />
                  <Input aria-label="Case label" value={cs.label} onChange={(e) => patch({ cases: cases.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} />
                  <Button size="icon-sm" variant="ghost" aria-label="Remove case" onClick={() => patch({ cases: cases.filter((_, j) => j !== i) })}><Trash2 /></Button>
                </div>
              ))}
            </div>
            <Button size="sm" variant="ghost" className="mt-2" onClick={() => patch({ cases: [...cases, { key: `case${cases.length + 1}`, label: `Case ${cases.length + 1}` }] })}><Plus />Add case</Button>
            <p className="mt-1 text-xs text-fg-subtle">Anything else goes to <b className="font-medium">default</b>.</p>
          </div>
        </div>
      );
    }
    case "logic.loop":
      return <div className="space-y-4"><Field label="List to loop over"><ExpressionField value={str(c.items)} onChange={(v) => patch({ items: v })} nodeNames={nodeNames} /></Field><Field label="Run at once" help="Items processed in parallel (1–10)"><Input type="number" min={1} max={10} value={str(c.concurrency, "1")} onChange={(e) => patch({ concurrency: Number(e.target.value) })} /></Field><p className="text-xs text-fg-subtle"><b className="font-medium">each</b> runs per item; <b className="font-medium">done</b> continues with all results.</p></div>;
    case "logic.merge":
      return <Field label="When to continue"><Select value={str(c.mode, "wait_all")} onValueChange={(v) => patch({ mode: v })} options={[{ value: "wait_all", label: "When every branch has finished" }, { value: "first", label: "As soon as one branch finishes" }]} /></Field>;
    case "logic.wait":
      return <div className="grid grid-cols-2 gap-3"><Field label="Wait for"><Input type="number" min={1} value={str(c.amount, "5")} onChange={(e) => patch({ amount: Number(e.target.value) })} /></Field><Field label="Unit"><Select value={str(c.unit, "minutes")} onValueChange={(v) => patch({ unit: v })} options={["seconds", "minutes", "hours", "days"].map((u) => ({ value: u, label: u }))} /></Field></div>;
    case "data.set": {
      const fields = (Array.isArray(c.fields) ? c.fields : []) as Array<{ key: string; value: string }>;
      return (
        <div className="space-y-2">
          {fields.map((f, i) => (
            <div key={i} className="grid grid-cols-[1fr_1.4fr_auto] items-start gap-2">
              <Input aria-label="Field name" placeholder="field" className="font-mono text-[12.5px]" value={f.key} onChange={(e) => patch({ fields: fields.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)) })} />
              <ExpressionField aria-label="Field value" value={f.value} onChange={(v) => patch({ fields: fields.map((x, j) => (j === i ? { ...x, value: v } : x)) })} nodeNames={nodeNames} />
              <Button size="icon" variant="ghost" aria-label="Remove field" onClick={() => patch({ fields: fields.filter((_, j) => j !== i) })}><Trash2 /></Button>
            </div>
          ))}
          <Button size="sm" variant="ghost" onClick={() => patch({ fields: [...fields, { key: "", value: "" }] })}><Plus />Add field</Button>
        </div>
      );
    }
    case "code.js":
      return (
        <div className="space-y-4">
          <Field label="JavaScript" help="Runs in an isolated sandbox with no network or file access. Return an object; $json is the previous step's output.">
            <Textarea rows={10} spellCheck={false} className="font-mono text-[12px] leading-[18px]" value={str(c.code)} onChange={(e) => patch({ code: e.target.value })} />
          </Field>
          <Field label="Time limit (ms)"><Input type="number" min={100} max={30000} value={str(c.timeoutMs, "2000")} onChange={(e) => patch({ timeoutMs: Number(e.target.value) })} /></Field>
        </div>
      );
    case "ai.agent": {
      const h = hires.find((x) => x.id === c.hireId);
      const notHired = !h || h.status !== "active";
      return <AgentSettings c={c} set={set} patch={patch} h={h} notHired={notHired} money={money} nodeNames={nodeNames} />;
    }
    case "ai.division":
      return (
        <div className="space-y-4">
          <Field label="Division"><Select value={str(c.divisionId) || undefined} placeholder="Choose a division" onValueChange={(v) => patch({ divisionId: v })} options={divisions.filter((d) => d.status !== "disbanded").map((d) => ({ value: d.id, label: d.name }))} /></Field>
          <Field label="Goal for this run"><ExpressionField multiline rows={5} value={str(c.goal)} onChange={(v) => patch({ goal: v })} nodeNames={nodeNames} /></Field>
        </div>
      );
    case "human.approval":
      return (
        <div className="space-y-4">
          <Field label="Who can approve"><Select value={str(c.approvers, "manager")} onValueChange={(v) => patch({ approvers: v })} options={[{ value: "manager", label: "Managers and above" }, { value: "admin", label: "Admins and owners" }, { value: "owner", label: "Owners only" }]} /></Field>
          <Field label="Question for the approver"><ExpressionField multiline value={str(c.message)} onChange={(v) => patch({ message: v })} nodeNames={nodeNames} /></Field>
          <Field label="Expire after (hours)" help="Expired requests count as rejected."><Input type="number" min={1} max={168} value={str(c.timeoutHours, "24")} onChange={(e) => patch({ timeoutHours: Number(e.target.value) })} /></Field>
        </div>
      );
    case "output":
      return <Field label="Result" help="Leave empty to return the previous step's output."><ExpressionField value={str(c.value)} onChange={(v) => patch({ value: v })} nodeNames={nodeNames} placeholder="{{ $json }}" /></Field>;
  }
}

export function Inspector({ node, onChange, onDelete, nodeNames }: { node: KzNode; onChange: (data: Partial<KzNode["data"]>) => void; onDelete: () => void; nodeNames: string[] }) {
  const meta = NODE_META[node.data.kzType as NodeType];
  const c = node.data.config;
  const exec = node.data.exec;
  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-border px-4 py-3">
        <div className="flex items-center gap-2"><meta.icon className="size-4 text-fg-subtle" /><p className="text-xs text-fg-subtle">{meta.label}</p><code className="ml-auto font-mono text-2xs text-fg-faint">{node.id}</code></div>
        <label htmlFor="node-name" className="sr-only">Step name</label>
        <input id="node-name" value={node.data.name} maxLength={80} onChange={(e) => onChange({ name: e.target.value })} className="mt-1 w-full rounded-md bg-transparent text-md font-semibold text-fg outline-none focus:bg-surface-2 focus:px-1.5" />
      </div>
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-4 py-4 scrollbar-thin">
        {exec && (
          <div className="rounded-lg border border-border bg-surface-2/60 p-3">
            <p className="flex items-center gap-2 text-xs font-medium text-fg">Last test run {exec.status === "success" ? <Badge tone="success">Succeeded</Badge> : exec.status === "error" ? <Badge tone="danger">Failed</Badge> : exec.status === "waiting" ? <Badge tone="warning">Waiting</Badge> : <Badge tone="accent">Running</Badge>}</p>
            {exec.output !== undefined && <pre className="mt-2 max-h-40 overflow-auto font-mono text-[11px] leading-4 text-fg-muted scrollbar-thin">{JSON.stringify(exec.output, null, 2)}</pre>}
            {exec.error && <p className="mt-2 text-xs text-danger">{exec.error}</p>}
          </div>
        )}
        <ConfigForm node={node} set={(config) => onChange({ config })} nodeNames={nodeNames.filter((n) => n !== node.data.name)} />
        {!node.data.kzType.startsWith("trigger.") && node.data.kzType !== "output" && (
          <details className="group border-t border-border pt-4">
            <summary className="flex cursor-pointer list-none items-center justify-between text-sm font-medium text-fg">Retries and timeout<span className="text-xs font-normal text-fg-subtle group-open:hidden">{str(c.retries, "0")} retries</span></summary>
            <div className="mt-3 grid grid-cols-3 gap-2">
              <Field label="Retries"><Input type="number" min={0} max={10} value={str(c.retries, "0")} onChange={(e) => onChange({ config: { ...c, retries: Number(e.target.value) } })} /></Field>
              <Field label="Delay (ms)"><Input type="number" min={0} step={500} value={str(c.retryDelayMs, "1000")} onChange={(e) => onChange({ config: { ...c, retryDelayMs: Number(e.target.value) } })} /></Field>
              <Field label="Timeout (s)"><Input type="number" min={1} value={str(c.timeoutSec, "120")} onChange={(e) => onChange({ config: { ...c, timeoutSec: Number(e.target.value) } })} /></Field>
            </div>
          </details>
        )}
        <p className="flex gap-2 text-xs text-fg-subtle"><Info className="mt-px size-3.5 shrink-0" />{meta.description}</p>
      </div>
      <div className="border-t border-border px-4 py-3"><Button variant="danger-ghost" size="sm" onClick={onDelete}><Trash2 />Delete step</Button></div>
    </div>
  );
}
