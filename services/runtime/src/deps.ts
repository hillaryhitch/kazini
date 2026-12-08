import type { InternalApi } from "./clients/api.js";
import type { Connectors } from "./clients/connectors.js";
import type { RuntimeConfig } from "./config.js";
import type { LlmClient } from "./llm/types.js";
import type { Logger } from "./logger.js";
import type { Metrics } from "./metrics.js";

/** Re-enqueue hook used by the workflow engine for long waits (> in-process cap). */
export type ScheduleResume = (job: { orgId: string; runId: string; workflowId: string; version: number; input: Record<string, unknown> }, delayMs: number, jobId: string) => Promise<void>;

export interface Deps {
  cfg: RuntimeConfig;
  api: InternalApi;
  connectors: Connectors;
  llm: LlmClient;
  log: Logger;
  metrics: Metrics;
  scheduleWorkflowResume?: ScheduleResume;
}
