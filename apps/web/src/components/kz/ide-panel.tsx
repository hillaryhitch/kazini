"use client";
/**
 * "Connect your IDE" (ARCHITECTURE section on the gateway): per-hire API keys for coding agents,
 * copy-paste setup snippets, and a usage chart. A plaintext key is shown exactly once.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Check, Copy, KeyRound, Plus, RefreshCw, ShieldAlert, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api";
import { compact, num, relTime } from "@/lib/format";
import type { GatewayEndpoints, GatewayKey, GatewayUsageDay, NewGatewayKey } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { useChartTokens } from "@/components/kz/charts";

export function CopyButton({ value, label = "Copy", className }: { value: string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      type="button" size="sm" variant="secondary" className={className}
      onClick={async () => {
        try { await navigator.clipboard.writeText(value); setDone(true); setTimeout(() => setDone(false), 1800); }
        catch { toast.error("Couldn't copy. Select the text and copy it manually."); }
      }}
    >
      {done ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}{done ? "Copied" : label}
    </Button>
  );
}

export function snippets(ep: GatewayEndpoints, key: string) {
  return {
    claude: `# Claude Code\nexport ANTHROPIC_BASE_URL="${ep.anthropic}"\nexport ANTHROPIC_AUTH_TOKEN="${key}"\nclaude`,
    openai: `# Any OpenAI-compatible client (Continue, Cline, Aider, the OpenAI SDKs)\nexport OPENAI_BASE_URL="${ep.openai}"\nexport OPENAI_API_KEY="${key}"\n\ncurl "$OPENAI_BASE_URL/chat/completions" \\\n  -H "Authorization: Bearer $OPENAI_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"kazini","messages":[{"role":"user","content":"Hello"}]}'`,
    vscode: `// VS Code settings.json (Continue / Cline style OpenAI-compatible provider)\n{\n  "apiProvider": "openai-compatible",\n  "openAiBaseUrl": "${ep.openai}",\n  "openAiApiKey": "${key}",\n  "openAiModelId": "kazini"\n}`,
  };
}

function SnippetTabs({ endpoints, keyText }: { endpoints: GatewayEndpoints; keyText: string }) {
  const s = snippets(endpoints, keyText);
  const items: Array<[keyof typeof s, string]> = [["claude", "Claude Code"], ["openai", "OpenAI-compatible"], ["vscode", "VS Code"]];
  return (
    <Tabs defaultValue="claude">
      <TabsList>{items.map(([k, l]) => <TabsTrigger key={k} value={k}>{l}</TabsTrigger>)}</TabsList>
      {items.map(([k]) => (
        <TabsContent key={k} value={k} className="mt-3">
          <div className="relative rounded-lg border border-border bg-surface-2">
            <CopyButton value={s[k]} label="Copy snippet" className="absolute right-2 top-2" />
            <pre data-testid={`snippet-${k}`} className="overflow-x-auto p-3 pr-32 font-mono text-xs leading-relaxed text-fg scrollbar-thin">{s[k]}</pre>
          </div>
        </TabsContent>
      ))}
    </Tabs>
  );
}

function UsageChart({ data }: { data: GatewayUsageDay[] }) {
  const t = useChartTokens();
  const rows = data.map((d) => ({ day: d.day, requests: d.requests, tokens: d.inputTokens + d.outputTokens }));
  const total = rows.reduce((a, r) => a + r.tokens, 0);
  if (!rows.length || (total === 0 && rows.every((r) => r.requests === 0))) {
    return <EmptyState compact icon={<KeyRound className="size-4" />} title="No requests yet" description="Usage appears here once an IDE calls the gateway with a key." />;
  }
  return (
    <div role="img" aria-label={`Gateway usage over the last ${rows.length} days: ${num(rows.reduce((a, r) => a + r.requests, 0))} requests, ${compact(total)} tokens`}>
      <ResponsiveContainer width="100%" height={180}>
        <BarChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke={t.grid} vertical={false} />
          <XAxis dataKey="day" tickFormatter={(d: string) => new Date(d + "T00:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short" })} tick={{ fill: t.text, fontSize: 11 }} axisLine={false} tickLine={false} />
          <YAxis tickFormatter={(v: number) => compact(v)} tick={{ fill: t.text, fontSize: 11 }} axisLine={false} tickLine={false} width={44} />
          <Tooltip
            cursor={{ fill: t.grid }}
            contentStyle={{ background: t.surface, border: `1px solid ${t.grid}`, borderRadius: 8, fontSize: 12 }}
            formatter={(v: number, n: string) => [num(v), n === "tokens" ? "Tokens" : "Requests"]}
          />
          <Bar dataKey="tokens" fill={t.c1} radius={[3, 3, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
      <p className="mt-1 text-xs text-fg-subtle">Tokens per day across all keys. Hover a bar for the request count.</p>
    </div>
  );
}

/** Shown once after create or rotate. The plaintext key is held in component state only. */
export function RevealKeyDialog({ fresh, onClose }: { fresh: NewGatewayKey | null; onClose: () => void }) {
  return (
    <Dialog open={!!fresh} onOpenChange={(o) => { if (!o) onClose(); }}>
      {fresh && (
        <DialogContent
          size="lg" title="Your API key" description="Copy it now. For your security it is stored only as a hash and cannot be shown again."
          footer={<Button variant="primary" onClick={onClose}>I have saved it</Button>}
        >
          <div className="space-y-4">
            <div className="flex items-center gap-2">
              <code data-testid="new-key" className="min-w-0 flex-1 break-all rounded-lg border border-border bg-surface-2 px-3 py-2 font-mono text-xs text-fg">{fresh.key}</code>
              <CopyButton value={fresh.key} />
            </div>
            <p className="flex items-start gap-2 text-xs text-fg-subtle"><ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warning" />Treat this like a password. Anyone with it can spend this agent&apos;s budget. Revoke it from this page if it leaks.</p>
            <SnippetTabs endpoints={fresh.endpoints} keyText={fresh.key} />
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}

function KeyRow({ k, onRotate, onRevoke, busy }: { k: GatewayKey; onRotate: () => void; onRevoke: () => void; busy: boolean }) {
  const expiring = k.status === "active" && k.expiresAt;
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3" data-testid="gateway-key-row">
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2 text-sm font-medium text-fg">
          <span className="truncate">{k.label}</span>
          {k.status === "revoked" ? <Badge tone="danger">Revoked</Badge> : expiring ? <Badge tone="warning">Expires {relTime(k.expiresAt)}</Badge> : <Badge tone="success" dot>Active</Badge>}
        </p>
        <p className="mt-0.5 font-mono text-xs text-fg-subtle">{k.prefix}...</p>
        <p className="mt-1 text-xs text-fg-subtle">
          {k.lastUsedAt ? `Last used ${relTime(k.lastUsedAt)}` : "Never used"} · {num(k.requestCount)} requests · {compact(k.inputTokens + k.outputTokens)} tokens · {k.rateLimitPerMin}/min
          {k.ipAllowlist.length ? ` · IPs: ${k.ipAllowlist.join(", ")}` : ""}
        </p>
      </div>
      {k.status === "active" && (
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" onClick={onRotate} disabled={busy}><RefreshCw className="size-3.5" />Rotate</Button>
          <Button size="sm" variant="danger" onClick={onRevoke} disabled={busy}><Trash2 className="size-3.5" />Revoke</Button>
        </div>
      )}
    </li>
  );
}

export function ConnectIdePanel({ hireId, agentName, canManage = true }: { hireId: string; agentName: string; canManage?: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["gateway-keys", hireId], queryFn: () => api.gateway.keys(hireId) });
  const [fresh, setFresh] = useState<NewGatewayKey | null>(null);
  const [creating, setCreating] = useState(false);
  const [label, setLabel] = useState("");
  const [ips, setIps] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: ["gateway-keys", hireId] });
  const fail = (e: Error) => toast.error(e instanceof ApiError ? e.message : "That didn't work");

  const create = useMutation({
    mutationFn: () => api.gateway.create(hireId, { label: label.trim() || undefined, ipAllowlist: ips.split(/[\s,]+/).filter(Boolean) }),
    onSuccess: (r) => { setFresh(r); setCreating(false); setLabel(""); setIps(""); refresh(); },
    onError: fail,
  });
  const rotate = useMutation({
    mutationFn: (id: string) => api.gateway.rotate(hireId, id, 60),
    onSuccess: (r) => { setFresh(r); toast.success("Key rotated", { description: "The old key keeps working for 60 minutes." }); refresh(); },
    onError: fail,
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.gateway.revoke(hireId, id),
    onSuccess: () => { toast.success("Key revoked"); refresh(); },
    onError: fail,
  });

  const data = q.data;
  const endpoints = data?.endpoints;
  return (
    <div className="space-y-4" data-testid="ide-panel">
      <Card>
        <CardHeader
          title="Connect your IDE"
          description={`Use ${agentName} from Claude Code, VS Code or any OpenAI-compatible tool. Usage is metered against this hire's budget.`}
          actions={canManage ? <Button size="sm" variant="primary" onClick={() => setCreating(true)} data-testid="create-key"><Plus className="size-3.5" />Create key</Button> : undefined}
        />
        <div className="px-5 pb-5">
          {q.isLoading ? <Skeleton className="h-24 w-full" /> : q.isError ? <ErrorState error={q.error} onRetry={() => q.refetch()} /> : data && (
            <>
              {data.keys.length === 0
                ? <EmptyState compact icon={<KeyRound className="size-4" />} title="No keys yet" description="Create a key to connect an IDE. It is shown once." />
                : <ul className="divide-y divide-border">{data.keys.map((k) => (
                  <KeyRow key={k.id} k={k} busy={rotate.isPending || revoke.isPending} onRotate={() => rotate.mutate(k.id)} onRevoke={() => revoke.mutate(k.id)} />
                ))}</ul>}
            </>
          )}
        </div>
      </Card>

      {endpoints && (
        <Card>
          <CardHeader title="Setup" description="Replace YOUR_KEY with the key you created. Nothing here contains a real key." />
          <div className="px-5 pb-5"><SnippetTabs endpoints={endpoints} keyText="YOUR_KEY" /></div>
        </Card>
      )}

      <Card>
        <CardHeader title="Usage" description="Last 14 days" />
        <div className="px-5 pb-5">{q.isLoading ? <Skeleton className="h-44 w-full" /> : <UsageChart data={data?.usage ?? []} />}</div>
      </Card>

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent
          size="sm" title="Create an API key" description="Give it a name you will recognise, such as the laptop it lives on."
          footer={<><Button variant="ghost" onClick={() => setCreating(false)}>Cancel</Button><Button variant="primary" loading={create.isPending} onClick={() => create.mutate()}>Create key</Button></>}
        >
          <div className="space-y-3">
            <Field label="Label" optional><Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Work laptop" maxLength={60} /></Field>
            <Field label="Allowed IP addresses" optional help="Comma separated. Leave blank to allow any address."><Input value={ips} onChange={(e) => setIps(e.target.value)} placeholder="203.0.113.7, 198.51.100.0/24" /></Field>
          </div>
        </DialogContent>
      </Dialog>
      <RevealKeyDialog fresh={fresh} onClose={() => setFresh(null)} />
    </div>
  );
}
