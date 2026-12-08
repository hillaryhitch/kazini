"use client";
/** "Needs setup" checklist for a hire whose template requires connections the requesting user does not have yet. */
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Circle } from "lucide-react";
import { api } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

const label = (alts: string[]) => alts.join(" or ");

export function useHireSetup(hireId: string) {
  return useQuery({ queryKey: ["setup", hireId], queryFn: () => api.connections.setup(hireId) });
}

export function NeedsSetupBadge({ hireId }: { hireId: string }) {
  const q = useHireSetup(hireId);
  return q.data?.needsSetup ? <Badge tone="warning" data-testid="needs-setup-badge">Needs setup</Badge> : null;
}

export function NeedsSetupCard({ hireId, name }: { hireId: string; name: string }) {
  const q = useHireSetup(hireId);
  if (!q.data?.needsSetup) return null;
  return (
    <Card className="mt-6 border-warning/40 bg-warning-soft/40 p-5" data-testid="needs-setup">
      <h2 className="text-md font-semibold text-fg">{name} needs setup</h2>
      <p className="mt-1 text-sm text-fg-muted">{name} will not start work until these are connected. Tasks you assign now will be refused with a note saying what is missing.</p>
      <ul className="mt-3 space-y-2">
        {q.data.items.map((i) => (
          <li key={i.requirement} className="flex items-center gap-2 text-sm">
            {i.satisfied ? <CheckCircle2 className="size-4 text-success" /> : <Circle className="size-4 text-fg-faint" />}
            <span className={i.satisfied ? "text-fg-muted" : "font-medium text-fg"}>{label(i.alternatives)}</span>
            {i.satisfied && <span className="text-xs text-fg-subtle">{i.via === "org" ? "shared by your organisation" : "connected by you"}</span>}
          </li>
        ))}
      </ul>
      <Button asChild variant="primary" size="sm" className="mt-4"><Link href="/connections">Open Connections</Link></Button>
    </Card>
  );
}
