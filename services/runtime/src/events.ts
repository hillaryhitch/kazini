import type { RunEvent } from "@kazini/shared";
import type { InternalApi } from "./clients/api.js";
import type { Logger } from "./logger.js";
import { errorMessage } from "./util.js";
import type { TrailRecorder } from "./trail.js";

type EventType = RunEvent["type"];

/**
 * Ordered, batched event emitter for one run. emit() never throws; events are flushed in order
 * on a single promise chain. Event delivery failures are logged but never fail the run.
 */
export class RunEvents {
  private buffer: RunEvent[] = [];
  private chain: Promise<void> = Promise.resolve();
  private scheduled = false;

  constructor(
    private readonly api: InternalApi,
    private readonly runId: string,
    private readonly log: Logger,
    /** Agent trail for the same run (§15); shared with every component that already receives `events`. */
    readonly trail?: TrailRecorder,
  ) {}

  emit(type: EventType, data: Record<string, unknown>): void {
    this.buffer.push({ type, data });
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        void this.flush();
      });
    }
  }

  flush(): Promise<void> {
    const batch = this.buffer.splice(0, this.buffer.length);
    if (batch.length > 0) {
      this.chain = this.chain.then(async () => {
        try {
          await this.api.postEvents(this.runId, batch);
        } catch (err) {
          this.log.warn({ runId: this.runId, err: errorMessage(err), count: batch.length }, "failed to post run events");
        }
      });
    }
    return this.chain;
  }
}
