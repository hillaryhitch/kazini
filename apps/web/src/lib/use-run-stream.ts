"use client";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, streamRun } from "./api";
import { qk } from "./queries";
import type { RunDetail, RunEventRecord, RunStatus } from "./types";

const TERMINAL: RunStatus[] = ["succeeded", "failed", "cancelled", "budget_exhausted"];

/**
 * Loads a run and keeps it live via SSE (or the mock stream), merging events by seq.
 * The stream starts after the last loaded seq; when the run ends the detail is refetched so
 * totals (charge, active time, output) are final.
 */
export function useRunStream(runId: string | null | undefined) {
  const qc = useQueryClient();
  const run = useQuery({ queryKey: qk.run(runId ?? "none"), queryFn: () => api.runs.get(runId!), enabled: !!runId });
  const [live, setLive] = useState<{ events: RunEventRecord[]; status: RunStatus | null; error: string | null }>({ events: [], status: null, error: null });
  const loaded = !!run.data;
  const startStatus = run.data?.status;

  useEffect(() => {
    setLive({ events: [], status: null, error: null });
    if (!runId || !loaded) return;
    if (startStatus && TERMINAL.includes(startStatus)) return; // nothing more will happen
    const after = Math.max(0, ...(qc.getQueryData<RunDetail>(qk.run(runId))?.events ?? []).map((e) => e.seq));
    const finish = () => {
      void qc.invalidateQueries({ queryKey: qk.run(runId) });
      for (const k of ["runs", "hires", "tasks", "memory", "divisions", "dashboard", "approvals", "trail"]) void qc.invalidateQueries({ queryKey: [k] });
    };
    return streamRun(runId, (m) => {
      if (m.type === "event") setLive((s) => (s.events.some((e) => e.seq === m.event.seq) ? s : { ...s, events: [...s.events, m.event] }));
      else if (m.type === "status") {
        setLive((s) => ({ ...s, status: m.status }));
        if (TERMINAL.includes(m.status)) finish();
      } else {
        setLive((s) => ({ ...s, status: m.status, error: m.error ?? null }));
        finish();
      }
    }, after);
  }, [runId, loaded, startStatus, qc]);

  const base = run.data;
  const seen = new Set(base?.events.map((e) => e.seq));
  const events = [...(base?.events ?? []), ...live.events.filter((e) => !seen.has(e.seq))].sort((a, b) => a.seq - b.seq);
  const status = live.status ?? base?.status;
  const data: RunDetail | undefined = base && status ? { ...base, status, error: base.error ?? live.error, events } : undefined;
  return { ...run, data, isLive: !!data && !TERMINAL.includes(data.status) };
}
