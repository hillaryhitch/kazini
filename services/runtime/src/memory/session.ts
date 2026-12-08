/**
 * Agent memory wiring (ARCHITECTURE.md §14): who/where an agent remembers, and the short-term session log.
 */
import { estimateTokens, memoryNamespace } from "@kazini/shared";
import type { InternalApi, RunContext } from "../clients/api.js";
import type { Logger } from "../logger.js";
import type { ChatMessage } from "../llm/types.js";
import { errorMessage } from "../util.js";

export interface MemoryScopeInfo {
  enabled: boolean;
  orgId: string;
  /** Short-term session id: the run id, or the division run id for division members. */
  sessionId: string;
  hireId?: string;
  divisionId?: string | null;
  /** Namespaces the api entitled this agent to read (never chosen by the model). */
  namespaces: string[];
  hireNamespace?: string;
  divisionNamespace?: string;
  userNamespace?: string;
}

const UUID_RE = /^[0-9a-f-]{36}$/i;

export function resolveMemoryScope(ctx: RunContext, opts: { orgId: string; runId: string; hireId?: string; divisionId?: string | null }): MemoryScopeInfo {
  const m = ctx.memory;
  const namespaces = (m?.namespaces ?? []).filter((n) => /^(org|division|hire|user|workflow)\/[0-9a-f-]{36}$/i.test(n));
  const enabled = !!m?.enabled && namespaces.length > 0;
  // Division members share their division run's session (parentRunId); api may pin it explicitly.
  const parent = ctx.run.parentRunId && opts.divisionId ? ctx.run.parentRunId : null;
  const sessionId = [m?.sessionId, parent, opts.runId].find((s): s is string => !!s && UUID_RE.test(s)) ?? opts.runId;
  const has = (ns: string | undefined) => (ns && namespaces.includes(ns) ? ns : undefined);
  return {
    enabled,
    orgId: opts.orgId,
    sessionId,
    hireId: opts.hireId,
    divisionId: opts.divisionId,
    namespaces,
    hireNamespace: has(opts.hireId ? memoryNamespace("hire", opts.hireId) : undefined),
    divisionNamespace: has(opts.divisionId ? memoryNamespace("division", opts.divisionId) : undefined),
    userNamespace: namespaces.find((n) => n.startsWith("user/")),
  };
}

export type MemoryRole = "system" | "user" | "assistant" | "tool" | "summary";

/** Render a chat message as a short-term memory event. */
export function messageToEvent(m: ChatMessage, roleOverride?: MemoryRole): { role: MemoryRole; content: string; tokenEstimate: number } {
  let content = m.content ?? "";
  if (m.role === "assistant" && m.tool_calls?.length) {
    content += (content ? "\n" : "") + m.tool_calls.map((t) => `[tool_call ${t.id}] ${t.function.name}(${t.function.arguments})`).join("\n");
  }
  if (m.role === "tool") content = `[tool_result ${m.tool_call_id}]\n${content}`;
  content = content.slice(0, 200_000);
  return { role: roleOverride ?? m.role, content, tokenEstimate: estimateTokens(content) };
}

/** Batched, ordered append-only log of turns to POST /internal/memory/events. Failures never fail a run. */
export class SessionLog {
  private buffer: ReturnType<typeof messageToEvent>[] = [];
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly api: InternalApi,
    private readonly scope: MemoryScopeInfo,
    private readonly log: Logger,
  ) {}

  append(m: ChatMessage, role?: MemoryRole): void {
    if (!this.scope.enabled) return;
    const ev = messageToEvent(m, role);
    if (!ev.content.trim()) return;
    this.buffer.push(ev);
    if (this.buffer.length >= 50) void this.flush();
  }

  flush(): Promise<void> {
    if (!this.scope.enabled) return this.chain;
    const batch = this.buffer.splice(0, this.buffer.length);
    if (batch.length) {
      this.chain = this.chain.then(async () => {
        try {
          await this.api.appendMemoryEvents({
            orgId: this.scope.orgId,
            sessionId: this.scope.sessionId,
            ...(this.scope.hireId ? { hireId: this.scope.hireId } : {}),
            events: batch,
          });
        } catch (err) {
          this.log.warn({ err: errorMessage(err), count: batch.length }, "failed to append memory events");
        }
      });
    }
    return this.chain;
  }
}
