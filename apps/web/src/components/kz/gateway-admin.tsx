"use client";
/** Admin gateway screens: every API key in the organisation, and the gateway policy form. */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api";
import { compact, num, relTime } from "@/lib/format";
import type { NewGatewayKey } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/input";
import { Segmented, Skeleton } from "@/components/ui/misc";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { RevealKeyDialog } from "@/components/kz/ide-panel";

export function AllKeysTab() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["gateway-keys-all"], queryFn: api.gateway.all });
  const [fresh, setFresh] = useState<NewGatewayKey | null>(null);
  const refresh = () => { void qc.invalidateQueries({ queryKey: ["gateway-keys-all"] }); };
  const fail = (e: Error) => toast.error(e instanceof ApiError ? e.message : "That didn't work");
  const rotate = useMutation({ mutationFn: (k: { hireId: string; id: string }) => api.gateway.rotate(k.hireId, k.id, 60), onSuccess: (r) => { setFresh(r); refresh(); }, onError: fail });
  const revoke = useMutation({ mutationFn: (k: { hireId: string; id: string }) => api.gateway.revoke(k.hireId, k.id), onSuccess: () => { toast.success("Key revoked"); refresh(); }, onError: fail });
  return (
    <Card>
      <CardHeader title="All API keys" description="Every IDE gateway key in this organisation. Full keys are never shown; rotate to issue a new one (the old one works for 60 minutes)." />
      <div className="px-5 pb-5">
        {q.isLoading ? <Skeleton className="h-32 w-full" /> : q.isError ? <ErrorState error={q.error} onRetry={() => q.refetch()} /> : !q.data?.length
          ? <EmptyState compact icon={<KeyRound className="size-4" />} title="No keys yet" description="Keys appear when someone hires an IDE agent." />
          : (
            <div className="overflow-x-auto scrollbar-thin">
              <table className="w-full min-w-[760px] text-left text-sm" data-testid="all-keys">
                <thead className="text-xs text-fg-subtle"><tr>{["Key", "Agent", "Owner", "Last used", "Usage", "Status", ""].map((h) => <th key={h} className="px-2 py-2 font-medium">{h}</th>)}</tr></thead>
                <tbody className="divide-y divide-border">
                  {q.data.map((k) => (
                    <tr key={k.id}>
                      <td className="px-2 py-2.5"><p className="text-fg">{k.label || "Untitled"}</p><p className="font-mono text-xs text-fg-subtle">{k.prefix}...</p></td>
                      <td className="px-2 py-2.5 text-fg-muted">{k.hireName}</td>
                      <td className="px-2 py-2.5 text-fg-muted">{k.createdByName ?? "Unknown"}</td>
                      <td className="px-2 py-2.5 text-fg-muted">{k.lastUsedAt ? relTime(k.lastUsedAt) : "Never"}</td>
                      <td className="tnum px-2 py-2.5 text-fg-muted">{num(k.requestCount)} req · {compact(k.inputTokens + k.outputTokens)} tok</td>
                      <td className="px-2 py-2.5">{k.status === "revoked" ? <Badge tone="danger">Revoked</Badge> : k.expiresAt ? <Badge tone="warning">Expires {relTime(k.expiresAt)}</Badge> : <Badge tone="success" dot>Active</Badge>}</td>
                      <td className="px-2 py-2.5 text-right">
                        {k.status === "active" && (
                          <span className="inline-flex gap-2">
                            <Button size="sm" variant="secondary" disabled={rotate.isPending} onClick={() => rotate.mutate({ hireId: k.hireId, id: k.id })} aria-label={`Rotate ${k.prefix}`}><RefreshCw className="size-3.5" />Rotate</Button>
                            <Button size="sm" variant="danger" disabled={revoke.isPending} onClick={() => revoke.mutate({ hireId: k.hireId, id: k.id })} aria-label={`Revoke ${k.prefix}`}><Trash2 className="size-3.5" />Revoke</Button>
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </div>
      <RevealKeyDialog fresh={fresh} onClose={() => setFresh(null)} />
    </Card>
  );
}

type Screening = "off" | "block" | "redact";
interface Policy { allowedModels?: string[]; screening?: Screening; maxTokens?: number; defaultIpAllowlist?: string[] }
const list = (s: string) => s.split(/[\s,]+/).filter(Boolean);

export function GatewayPolicyTab() {
  const qc = useQueryClient();
  const org = useQuery({ queryKey: ["org"], queryFn: api.orgs.current });
  const cur = ((org.data?.settings as { gateway?: Policy } | undefined)?.gateway ?? {}) as Policy;
  const [models, setModels] = useState<string | null>(null);
  const [screening, setScreening] = useState<Screening | null>(null);
  const [max, setMax] = useState<string | null>(null);
  const [ips, setIps] = useState<string | null>(null);
  const v = {
    models: models ?? (cur.allowedModels ?? []).join(", "), screening: screening ?? cur.screening ?? "off",
    max: max ?? String(cur.maxTokens ?? 8192), ips: ips ?? (cur.defaultIpAllowlist ?? []).join(", "),
  };
  const maxN = Number(v.max);
  const maxErr = !Number.isInteger(maxN) || maxN < 1 || maxN > 200000 ? "A whole number from 1 to 200000" : undefined;
  const save = useMutation({
    mutationFn: () => api.orgs.update({ settings: { ...(org.data?.settings ?? {}), gateway: { allowedModels: list(v.models), screening: v.screening, maxTokens: maxN, defaultIpAllowlist: list(v.ips) } } }),
    onSuccess: () => { toast.success("Gateway policy saved"); setModels(null); setScreening(null); setMax(null); setIps(null); void qc.invalidateQueries({ queryKey: ["org"] }); },
    onError: (e: Error) => toast.error("Couldn't save", { description: e.message }),
  });
  if (org.isLoading) return <Skeleton className="h-64 w-full max-w-3xl" />;
  return (
    <Card className="max-w-3xl" data-testid="gateway-policy">
      <CardHeader title="Gateway policy" description="Applies to every request that comes through an IDE key, for every hire in this organisation." />
      <form className="space-y-4 px-5 pb-5" onSubmit={(e) => { e.preventDefault(); if (!maxErr) save.mutate(); }}>
        <Field label="Allowed models" optional help="Comma separated. Leave empty to allow only the default model."><Input value={v.models} onChange={(e) => setModels(e.target.value)} placeholder="claude-sonnet-5-5" /></Field>
        <div>
          <p className="mb-1.5 text-sm font-medium text-fg">Screen prompts for secrets and personal data</p>
          <Segmented<Screening> label="Screening" value={v.screening} onChange={setScreening} options={[{ value: "off", label: "Off" }, { value: "redact", label: "Redact" }, { value: "block", label: "Block" }]} />
          <p className="mt-1.5 text-xs text-fg-subtle">Redact rewrites matches before the request leaves your organisation. Block rejects the request.</p>
        </div>
        <Field label="Max tokens per request" error={maxErr}><Input inputMode="numeric" value={v.max} onChange={(e) => setMax(e.target.value)} /></Field>
        <Field label="Default IP allowlist for new keys" optional help="Addresses or CIDR ranges, comma separated. A key created with its own list keeps that list."><Input value={v.ips} onChange={(e) => setIps(e.target.value)} placeholder="203.0.113.0/24" /></Field>
        <Button type="submit" variant="primary" loading={save.isPending} disabled={!!maxErr}>Save policy</Button>
      </form>
    </Card>
  );
}
