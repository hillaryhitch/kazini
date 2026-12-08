/**
 * BullMQ producer. Payloads are validated against the shared job schemas and carry ids only.
 */
import { Queue, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";
import {
  AgentTaskJob, DivisionRunJob, QUEUES, WorkflowRunJob,
  type AgentTaskJob as AgentTaskJobT, type DivisionRunJob as DivisionRunJobT, type WorkflowRunJob as WorkflowRunJobT,
} from "@kazini/shared";

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];
export interface EnqueuedJob { queue: QueueName; jobId: string; data: unknown }

export interface Enqueuer {
  agentTask(job: AgentTaskJobT): Promise<string>;
  divisionRun(job: DivisionRunJobT): Promise<string>;
  workflowRun(job: WorkflowRunJobT): Promise<string>;
  /** Best-effort removal of a still-waiting job (e.g. on cancel). */
  remove(queue: QueueName, jobId: string): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

const defaults: JobsOptions = {
  // Runtime workers are idempotent per runId (they reload state from /internal context and dedupe
  // usage with x-kz-idempotency-key), so transient worker failures are retried.
  attempts: 3,
  backoff: { type: "exponential", delay: 2000 },
  removeOnComplete: { age: 24 * 3600, count: 5000 },
  removeOnFail: { age: 7 * 24 * 3600 },
};

/**
 * jobId = runId (duplicate enqueues of the same run are no-ops); resumes use `runId:resume:<n>`
 * (BullMQ allows ':' only in exactly this 3-part form).
 */
let resumeCounter = 0;
export function jobIdFor(runId: string, resume?: boolean): string {
  return resume ? `${runId}:resume:${Date.now()}${(resumeCounter++ % 1000).toString().padStart(3, "0")}` : runId;
}

export class BullEnqueuer implements Enqueuer {
  private readonly connection: Redis;
  private readonly queues = new Map<QueueName, Queue>();
  constructor(redisUrl: string, private readonly prefix = "bull") {
    this.connection = new Redis(redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: true, lazyConnect: false });
    this.connection.on("error", () => { /* surfaced through readiness checks */ });
  }
  private q(name: QueueName): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: this.connection, prefix: this.prefix, defaultJobOptions: defaults });
      this.queues.set(name, q);
    }
    return q;
  }
  async agentTask(job: AgentTaskJobT) {
    const data = AgentTaskJob.parse(job);
    const id = jobIdFor(data.runId, data.resume);
    await this.q(QUEUES.agentTask).add("agent-task", data, { jobId: id });
    return id;
  }
  async divisionRun(job: DivisionRunJobT) {
    const data = DivisionRunJob.parse(job);
    const id = jobIdFor(data.runId, data.resume);
    await this.q(QUEUES.divisionRun).add("division-run", data, { jobId: id });
    return id;
  }
  async workflowRun(job: WorkflowRunJobT) {
    const data = WorkflowRunJob.parse(job);
    const id = jobIdFor(data.runId, data.resume);
    await this.q(QUEUES.workflowRun).add("workflow-run", data, { jobId: id });
    return id;
  }
  async remove(queue: QueueName, jobId: string) {
    try {
      const job = await this.q(queue).getJob(jobId);
      if (job && (await job.isWaiting() || await job.isDelayed())) await job.remove();
    } catch { /* best effort */ }
  }
  async ping() {
    try { return (await this.connection.ping()) === "PONG"; } catch { return false; }
  }
  async close() {
    await Promise.all([...this.queues.values()].map((q) => q.close()));
    this.connection.disconnect();
  }
}

/** In-memory enqueuer for tests. */
export class MemoryEnqueuer implements Enqueuer {
  jobs: EnqueuedJob[] = [];
  async agentTask(job: AgentTaskJobT) { const d = AgentTaskJob.parse(job); const id = jobIdFor(d.runId, d.resume); this.jobs.push({ queue: QUEUES.agentTask, jobId: id, data: d }); return id; }
  async divisionRun(job: DivisionRunJobT) { const d = DivisionRunJob.parse(job); const id = jobIdFor(d.runId, d.resume); this.jobs.push({ queue: QUEUES.divisionRun, jobId: id, data: d }); return id; }
  async workflowRun(job: WorkflowRunJobT) { const d = WorkflowRunJob.parse(job); const id = jobIdFor(d.runId, d.resume); this.jobs.push({ queue: QUEUES.workflowRun, jobId: id, data: d }); return id; }
  async remove(queue: QueueName, jobId: string) { this.jobs = this.jobs.filter((j) => !(j.queue === queue && j.jobId === jobId)); }
  async ping() { return true; }
  async close() {}
}
