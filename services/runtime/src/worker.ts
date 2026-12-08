/**
 * Kazini runtime entry point: BullMQ workers for agent-task, division-run and workflow-run,
 * plus a tiny health/metrics HTTP server.
 */
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import dotenv from "dotenv";
import { Queue, UnrecoverableError, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";
import { QUEUES } from "@kazini/shared";
import { ZodError } from "zod";
import { ApiClient } from "./clients/api.js";
import { ConnectorsClient } from "./clients/connectors.js";
import { loadConfig } from "./config.js";
import type { Deps } from "./deps.js";
import { executeAgentTask } from "./agent/executor.js";
import { executeDivisionRun } from "./division/orchestrator.js";
import { createLlmClient } from "./llm/index.js";
import { createLogger } from "./logger.js";
import { Metrics } from "./metrics.js";
import { startHttpServer } from "./server.js";
import { executeWorkflowRun } from "./workflow/engine.js";
import { errorMessage } from "./util.js";

const here = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(here, "../../../.env") });

async function main() {
  const cfg = loadConfig();
  const log = createLogger(cfg.logLevel);
  if (!cfg.internalToken) {
    log.fatal("KZ_INTERNAL_TOKEN is not set; refusing to start");
    process.exit(1);
  }
  const metrics = new Metrics();
  let shuttingDown = false;
  const connection = { url: cfg.redisUrl, maxRetriesPerRequest: null } as const;
  const redis = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null, lazyConnect: false });
  const workflowQueue = new Queue(QUEUES.workflowRun, { connection: { url: cfg.redisUrl } });

  const deps: Deps = {
    cfg,
    log,
    metrics,
    api: new ApiClient(cfg.apiUrl, cfg.internalToken),
    connectors: new ConnectorsClient(cfg.connectorsUrl, cfg.internalToken),
    llm: createLlmClient(cfg),
    scheduleWorkflowResume: async (data, delayMs, jobId) => {
      await workflowQueue.add("resume", { ...data, resume: true }, { delay: Math.max(0, delayMs), jobId, removeOnComplete: 1000, removeOnFail: 5000, attempts: 3, backoff: { type: "exponential", delay: 5_000 } });
    },
  };
  log.info({ llm: deps.llm.name, api: cfg.apiUrl, connectors: cfg.connectorsUrl, concurrency: cfg.concurrency }, "runtime starting");

  const wrap = (queue: string, fn: (deps: Deps, data: unknown) => Promise<{ status: string }>) => async (job: Job) => {
    metrics.inc(`jobs_started.${queue}`);
    const started = Date.now();
    try {
      const res = await fn(deps, job.data);
      metrics.inc(`jobs_completed.${queue}`);
      log.info({ queue, jobId: job.id, runId: (job.data as { runId?: string })?.runId, status: res.status, ms: Date.now() - started }, "job done");
      return res;
    } catch (err) {
      metrics.inc(`jobs_failed.${queue}`);
      if (err instanceof ZodError) throw new UnrecoverableError(`invalid job payload: ${err.issues.map((i) => i.path.join(".") + " " + i.message).join("; ")}`);
      log.error({ queue, jobId: job.id, err: errorMessage(err) }, "job failed");
      throw err;
    }
  };

  const workerOpts = (concurrency: number) => ({ connection, concurrency, lockDuration: 60_000, stalledInterval: 30_000, maxStalledCount: 2 });
  const workers = [
    new Worker(QUEUES.agentTask, wrap(QUEUES.agentTask, executeAgentTask), workerOpts(cfg.concurrency.agent)),
    new Worker(QUEUES.divisionRun, wrap(QUEUES.divisionRun, executeDivisionRun), workerOpts(cfg.concurrency.division)),
    new Worker(QUEUES.workflowRun, wrap(QUEUES.workflowRun, executeWorkflowRun), workerOpts(cfg.concurrency.workflow)),
  ];
  for (const w of workers) w.on("error", (err) => log.error({ queue: w.name, err: errorMessage(err) }, "worker error"));

  const server = startHttpServer(cfg.port, metrics, async () => {
    let redisOk = false;
    try {
      redisOk = (await redis.ping()) === "PONG";
    } catch {
      redisOk = false;
    }
    return { ok: redisOk && !shuttingDown, redis: redisOk, llm: deps.llm.name, shuttingDown, workers: workers.map((w) => ({ queue: w.name, running: w.isRunning() })) };
  });
  log.info({ port: cfg.port }, "health server listening");

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, "shutting down: waiting for active jobs");
    const force = setTimeout(() => {
      log.warn("forced exit after shutdown timeout");
      process.exit(1);
    }, Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 30_000));
    force.unref();
    await Promise.allSettled(workers.map((w) => w.close()));
    await Promise.allSettled([workflowQueue.close(), redis.quit()]);
    server.close();
    log.info("bye");
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("unhandledRejection", (reason) => log.error({ err: errorMessage(reason) }, "unhandled rejection"));
}

main().catch((err) => {
  console.error("runtime failed to start:", err);
  process.exit(1);
});
