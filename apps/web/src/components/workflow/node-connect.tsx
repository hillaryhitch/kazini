"use client";
/** Connection and hiring blocks used inside the workflow node settings: connect without leaving the node. */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Circle, Link2, UserPlus, Send } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { useCatalog, useConnectors } from "@/lib/queries";
import { useCan } from "@/lib/permissions";
import { kes } from "@/lib/format";
import type { AgentTemplate, Connection } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { AddCredentialDialog } from "@/components/kz/credential-form";
import { RequestAgentDialog } from "@/components/kz/hire-requests";

export const useConnectionList = () => useQuery({ queryKey: ["connections"], queryFn: api.connections.list });

/** The connection a run would use for this connector: the person's own first, then one shared with the organisation. */
export function pickConnection(list: Connection[] | undefined, connector: string): Connection | null {
  const mine = list?.filter((c) => c.connector === connector) ?? [];
  return mine.find((c) => c.mine) ?? mine.find((c) => c.scope === "org") ?? null;
}

export function useRefreshAfterConnect() {
  const qc = useQueryClient();
  return () => { void qc.invalidateQueries({ queryKey: ["connections"] }); void qc.invalidateQueries({ queryKey: ["hire-setup"] }); void qc.invalidateQueries({ queryKey: ["setup"] }); void qc.invalidateQueries({ queryKey: ["credentials"] }); };
}

/** One line: connected or not, with a "Connect here" button that opens the same form as the Connections page. */
export function ConnectRow({ label, connector, alternatives }: { label: string; connector: string; alternatives?: string[] }) {
  const list = useConnectionList();
  const connectors = useConnectors();
  const isAdmin = useCan("catalog.manage");
  const refresh = useRefreshAfterConnect();
  const [open, setOpen] = useState(false);
  const keys = alternatives?.length ? alternatives : [connector];
  const found = keys.map((k) => pickConnection(list.data, k)).find(Boolean) ?? null;
  return (
    <div className="flex items-center gap-2 text-sm" data-testid={`connect-${connector}`}>
      {found ? <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden /> : <Circle className="size-4 shrink-0 text-fg-faint" aria-hidden />}
      <span className={found ? "text-fg-muted" : "font-medium text-fg"}>{label}</span>
      {found ? <span className="ml-auto text-xs text-success">Connected{found.scope === "org" ? ", shared by your organisation" : ""}</span> : (
        <Button size="xs" className="ml-auto" onClick={() => setOpen(true)}><Link2 />Connect here</Button>
      )}
      {open && <AddCredentialDialog connectors={connectors.data ?? []} initial={keys[0]} connection canShare={isAdmin} onClose={() => { setOpen(false); refresh(); }} />}
    </div>
  );
}

/** Hire (admins) or request (everyone else) an agent a step points at but nobody has hired yet. */
export function HireOrRequest({ templateId, onHired }: { templateId: string; onHired: (hireId: string) => void }) {
  const canHire = useCan("hires.create");
  const catalog = useCatalog();
  const qc = useQueryClient();
  const [asking, setAsking] = useState(false);
  const tpl: AgentTemplate | undefined = catalog.data?.find((t) => t.id === templateId);
  const hire = useMutation({
    mutationFn: () => api.hires.create({ templateId, budgetCapKes: Math.max(100, Math.round((tpl?.hourlyRateKes ?? 100) * 20)), toolGrants: [], autoApprove: false }),
    onSuccess: (h) => { void qc.invalidateQueries({ queryKey: ["hires"] }); toast.success(`${h.displayName} hired`, { description: "20 hours of budget to start. You can change it on the team page." }); onHired(h.id); },
    onError: (e: Error) => toast.error("Couldn't hire", { description: e.message }),
  });
  if (!tpl) return null;
  return (
    <div role="note" className="rounded-md border border-warning/40 bg-warning-soft/40 p-3 text-sm" data-testid="agent-not-hired">
      <p className="font-medium text-fg">{tpl.name} is not hired yet</p>
      <p className="mt-0.5 text-xs text-fg-muted">This step cannot run until the agent is on your team.</p>
      {canHire
        ? <Button size="sm" variant="primary" className="mt-2" loading={hire.isPending} onClick={() => hire.mutate()}><UserPlus />Hire {tpl.name}{` for 20 h (${kes(tpl.hourlyRateKes * 20)})`}</Button>
        : <Button size="sm" className="mt-2" onClick={() => setAsking(true)}><Send />Request {tpl.name}</Button>}
      {asking && <RequestAgentDialog open onOpenChange={(o) => setAsking(o)} target={{ templateId: tpl.id, name: tpl.name, title: tpl.title }} />}
    </div>
  );
}
