import type { CreateRunInput, RunInfo } from "./clients/api.js";
import type { Deps } from "./deps.js";
import { errorMessage, sleep, TERMINAL_RUN_STATUSES } from "./util.js";

export interface ChildRunResult {
  runId: string;
  status: RunInfo["status"];
  output: unknown;
  error: string | null;
}

/**
 * Poll a run until it reaches a terminal status. Transient polling errors are tolerated
 * (up to a few in a row); the overall wait is bounded by timeoutMs.
 */
export async function awaitRun(
  deps: Deps,
  runId: string,
  opts: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<ChildRunResult> {
  const timeoutMs = opts.timeoutMs ?? deps.cfg.childRunTimeoutMs;
  const basePoll = opts.pollMs ?? deps.cfg.childRunPollMs;
  const deadline = Date.now() + timeoutMs;
  let poll = basePoll;
  let consecutiveErrors = 0;
  while (true) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
    try {
      const run = await deps.api.getRunStatus(runId);
      consecutiveErrors = 0;
      if (TERMINAL_RUN_STATUSES.has(run.status)) {
        return { runId, status: run.status, output: run.output ?? null, error: run.error ?? null };
      }
    } catch (err) {
      consecutiveErrors += 1;
      deps.log.warn({ runId, err: errorMessage(err) }, "polling child run failed");
      if (consecutiveErrors >= 5) throw new Error(`could not poll child run ${runId}: ${errorMessage(err)}`);
    }
    if (Date.now() >= deadline) throw new Error(`child run ${runId} did not finish within ${Math.round(timeoutMs / 1000)}s`);
    await sleep(Math.min(poll, Math.max(0, deadline - Date.now())), opts.signal);
    poll = Math.min(Math.round(poll * 1.5), Math.max(basePoll, 5_000));
  }
}

export async function createChildRun(deps: Deps, input: CreateRunInput): Promise<string> {
  const { runId } = await deps.api.createRun(input);
  deps.metrics.inc("child_runs_created");
  return runId;
}
