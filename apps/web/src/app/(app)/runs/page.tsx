"use client";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { qk, LIVE_MS } from "@/lib/queries";
import { Page, PageHeader } from "@/components/shell/page";
import { Card } from "@/components/ui/card";
import { Segmented, Skeleton } from "@/components/ui/misc";
import { Select } from "@/components/ui/select";
import { ErrorState } from "@/components/ui/states";
import { RunsTable } from "@/components/kz/runs-table";
import { RUN_STATUS } from "@/components/kz/status";
import { hoursNum, kes, usd } from "@/lib/format";
import { useCan } from "@/lib/permissions";

export default function RunsPage() {
  const [kind, setKind] = useState<"all" | "agent" | "division" | "workflow">("all");
  const [status, setStatus] = useState("all");
  const f = { kind: kind === "all" ? undefined : kind, status: status === "all" ? undefined : status };
  const runs = useQuery({ queryKey: qk.runs(f), queryFn: () => api.runs.list(f), refetchInterval: LIVE_MS });
  const data = runs.data ?? [];
  const total = data.reduce((s, r) => s + r.chargeKes, 0);
  const cost = data.reduce((s, r) => s + r.costUsd, 0);
  const money = useCan("benefits.view");
  return (
    <Page>
      <PageHeader title="Runs" description="Every piece of work: agent tasks, division runs and workflow executions, with full timelines." />
      <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center">
        <Segmented label="Kind" value={kind} onChange={setKind} options={[{ value: "all", label: "All" }, { value: "agent", label: "Agents" }, { value: "division", label: "Divisions" }, { value: "workflow", label: "Workflows" }]} />
        <Select aria-label="Status" className="sm:w-48" value={status} onValueChange={setStatus} options={[{ value: "all", label: "Any status" }, ...Object.entries(RUN_STATUS).map(([value, s]) => ({ value, label: s.label }))]} />
        {data.length > 0 && <p className="tnum text-sm text-fg-subtle sm:ml-auto">{data.length} runs{money ? <>, {usd(cost)} model cost, {kes(total)} charged</> : <>, {hoursNum(data.reduce((s, r) => s + r.activeSeconds, 0) / 3600)} agent-hours</>}</p>}
      </div>
      <Card className="overflow-hidden">
        {runs.error ? <ErrorState error={runs.error} onRetry={() => runs.refetch()} /> : runs.isLoading ? <div className="space-y-2 p-4">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-10" />)}</div> : <RunsTable runs={data} />}
      </Card>
    </Page>
  );
}
