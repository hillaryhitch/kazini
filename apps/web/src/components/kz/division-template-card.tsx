"use client";
import Link from "next/link";
import { Network } from "lucide-react";
import { useCatalog } from "@/lib/queries";
import { useState } from "react";
import { Send } from "lucide-react";
import { Can, useCan } from "@/lib/permissions";
import { RequestAgentDialog } from "./hire-requests";
import { kes, kesCompact } from "@/lib/format";
import type { DivisionTemplate } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { AgentPortrait } from "./portrait";

export function TemplateCard({ t }: { t: DivisionTemplate }) {
  const catalog = useCatalog();
  const roles = t.structure.roles.map((r) => ({ r, tpl: catalog.data?.find((x) => x.id === r.templateId) }));
  const hourly = roles.reduce((s, x) => s + (x.tpl?.hourlyRateKes ?? 0), 0);
  const money = useCan("benefits.view");
  const [requesting, setRequesting] = useState(false);
  return (
    <Card className="flex flex-col p-4">
      <div className="flex items-center gap-2"><Network className="size-4 text-accent-text" /><p className="text-md font-semibold text-fg">{t.name}</p></div>
      <p className="mt-1.5 text-sm text-fg-subtle">{t.summary}</p>
      <ul className="mt-4 space-y-2">
        {roles.map(({ r, tpl }) => (
          <li key={r.key} className="flex items-center gap-2.5 text-sm">
            {tpl ? <AgentPortrait seed={tpl.id} category={tpl.category} size={22} /> : <span className="size-[22px] rounded-md bg-surface-3" />}
            <span className="text-fg">{r.title}</span>
            {r.reportsTo === null && <Badge tone="accent">Lead</Badge>}
            <span className="ml-auto truncate text-xs text-fg-subtle">{tpl?.name}</span>
          </li>
        ))}
      </ul>
      <div className="mt-5 flex items-center justify-between gap-3 border-t border-border-subtle pt-3">
        <p className="tnum text-xs text-fg-subtle">{money ? <>Up to {kes(hourly)}/h with everyone working · default budget {kesCompact(t.defaultBudgetKes)}</> : <>{roles.length} agents with a lead</>}</p>
        <Can permission="divisions.create" fallback={<Can permission="hires.request"><Button size="sm" onClick={() => setRequesting(true)}><Send />Request this division</Button></Can>}><Button asChild size="sm"><Link href={`/divisions/new?template=${t.id}`}>Use template</Link></Button></Can>
      </div>
      {!money && <RequestAgentDialog open={requesting} onOpenChange={setRequesting} target={{ divisionTemplateId: t.id, name: t.name }} />}
    </Card>
  );
}

