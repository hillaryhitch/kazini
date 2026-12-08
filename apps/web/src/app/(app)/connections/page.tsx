"use client";
import Link from "next/link";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plug, Plus, Unplug, Users } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api";
import { useConnectors } from "@/lib/queries";
import { useCan } from "@/lib/permissions";
import { relTime } from "@/lib/format";
import type { Connection, Connector } from "@/lib/types";
import { Page, PageHeader } from "@/components/shell/page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/misc";
import { ErrorState } from "@/components/ui/states";
import { ConnectorMark } from "@/components/kz/portrait";
import { AddCredentialDialog } from "@/components/kz/credential-form";
import { groupConnectors } from "@/lib/connection-groups";

export default function ConnectionsPage() {
  const qc = useQueryClient();
  const connectors = useConnectors();
  const conns = useQuery({ queryKey: ["connections"], queryFn: api.connections.list });
  const isAdmin = useCan("hires.create");
  const [adding, setAdding] = useState<string | null>(null);
  const groups = useMemo(() => groupConnectors(connectors.data ?? []).filter((g) => isAdmin || g.title !== "Imported agent sources"), [connectors.data, isAdmin]);
  const disconnect = useMutation({
    mutationFn: (id: string) => api.connections.remove(id),
    onSuccess: () => { toast.success("Disconnected"); void qc.invalidateQueries({ queryKey: ["connections"] }); void qc.invalidateQueries({ queryKey: ["setup"] }); },
    onError: (e: Error) => toast.error(e instanceof ApiError ? e.message : "Couldn't disconnect"),
  });
  const byConnector = (key: string): Connection[] => (conns.data ?? []).filter((c) => c.connector === key);
  const error = connectors.error ?? conns.error;
  return (
    <Page>
      <PageHeader title="Connections" description="The accounts your agents work through. Connect your own, and only your agents' runs for you can use it. Admins can share one with the whole organisation." />
      {error ? <ErrorState error={error} onRetry={() => { void connectors.refetch(); void conns.refetch(); }} /> : connectors.isLoading || conns.isLoading ? <Skeleton className="h-64 w-full" /> : (
        <div className="space-y-8" data-testid="connections">
          {groups.map((g) => (
            <section key={g.title} aria-label={g.title}>
              <h2 className="mb-3 text-md font-semibold text-fg">{g.title}</h2>
              <div className="grid gap-3 md:grid-cols-2">
                {g.items.map((c) => {
                  const mine = byConnector(c.key);
                  return (
                    <Card key={c.key} className="p-4" data-testid={`conn-${c.key}`}>
                      <div className="flex items-start gap-3">
                        <ConnectorMark name={c.name} category={c.category} icon={c.icon} iconType={c.iconType} size={36} />
                        <div className="min-w-0 flex-1">
                          <p className="flex items-center gap-2 font-medium text-fg">{c.name}{mine.length ? <Badge tone="success" dot>Connected</Badge> : <Badge tone="neutral">Not connected</Badge>}</p>
                          <p className="mt-0.5 line-clamp-2 text-xs text-fg-subtle">{c.description}</p>
                        </div>
{c.category === "agent-source"
                          ? <Link href="/hire" className="text-sm text-accent-text hover:underline" aria-label={`Import a ${c.name}`}>Import an agent</Link>
                          : <Button size="sm" variant={mine.length ? "secondary" : "primary"} onClick={() => setAdding(c.key)} aria-label={`Connect ${c.name}`}><Plus className="size-3.5" />{mine.length ? "Add another" : "Connect"}</Button>}
                      </div>
                      {mine.length > 0 && (
                        <ul className="mt-3 divide-y divide-border border-t border-border">
                          {mine.map((x) => (
                            <li key={x.id} className="flex items-center gap-3 py-2 text-sm">
                              <div className="min-w-0 flex-1">
                                <p className="truncate text-fg">{x.name}</p>
                                <p className="text-xs text-fg-subtle">
                                  {x.scope === "org" ? <span className="inline-flex items-center gap-1"><Users className="size-3" />Shared with everyone</span> : x.mine ? "Connected by you" : `Connected by ${x.ownerName ?? "a teammate"}`} · {relTime(x.createdAt)}
                                </p>
                              </div>
                              {x.removable && <Button size="sm" variant="ghost" onClick={() => disconnect.mutate(x.id)} disabled={disconnect.isPending} aria-label={`Disconnect ${x.name}`}><Unplug className="size-3.5" />Disconnect</Button>}
                            </li>
                          ))}
                        </ul>
                      )}
                    </Card>
                  );
                })}
              </div>
            </section>
          ))}
          {!groups.length && <p className="flex items-center gap-2 text-sm text-fg-subtle"><Plug className="size-4" />No connectors are available.</p>}
        </div>
      )}
      {adding && <AddCredentialDialog connectors={connectors.data ?? []} initial={adding} connection canShare={isAdmin} onClose={() => setAdding(null)} />}
    </Page>
  );
}
