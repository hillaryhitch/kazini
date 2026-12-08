/**
 * Client for the connectors service (ARCHITECTURE.md §10). The catalog is cached in-process.
 */
import { z } from "zod";
import type { Credential } from "./api.js";
import { InternalHttp, HttpError } from "./http.js";
import { errorMessage } from "../util.js";

export const CatalogActionSchema = z
  .object({
    key: z.string(),
    name: z.string().default(""),
    description: z.string().default(""),
    risk: z.enum(["low", "high"]).catch("high"), // unknown risk => treat as high (secure default)
    inputSchema: z.record(z.string(), z.unknown()).default({ type: "object", properties: {} }),
    outputSchema: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();
export type CatalogAction = z.infer<typeof CatalogActionSchema>;

export const CatalogConnectorSchema = z
  .object({
    key: z.string(),
    name: z.string().default(""),
    category: z.string().default(""),
    description: z.string().default(""),
    actions: z.array(CatalogActionSchema).default([]),
  })
  .passthrough();
export type CatalogConnector = z.infer<typeof CatalogConnectorSchema>;

export interface ExecuteArgs {
  connector: string;
  action: string;
  input: Record<string, unknown>;
  credential?: Credential;
  manifest?: unknown;
  orgId: string;
  runId?: string;
}

export interface ExecuteResult {
  ok: boolean;
  output?: unknown;
  error?: string;
  /** Machine-readable error code from the connectors service (e.g. "blocked" for SSRF protection). */
  code?: string;
}

export interface Connectors {
  catalog(): Promise<CatalogConnector[]>;
  findAction(connector: string, action: string): Promise<CatalogAction | undefined>;
  execute(args: ExecuteArgs, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ExecuteResult>;
}

export class ConnectorsClient implements Connectors {
  private readonly http: InternalHttp;
  private cache: { at: number; data: CatalogConnector[] } | null = null;
  private inflight: Promise<CatalogConnector[]> | null = null;

  constructor(baseUrl: string, token: string, private readonly cacheTtlMs = 60_000) {
    this.http = new InternalHttp(baseUrl, token, { timeoutMs: 15_000, retries: 2 });
  }

  async catalog(): Promise<CatalogConnector[]> {
    if (this.cache && Date.now() - this.cache.at < this.cacheTtlMs) return this.cache.data;
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        const body = await this.http.request<unknown>("/connectors");
        const list = Array.isArray(body) ? body : ((body as { connectors?: unknown[]; data?: unknown[] })?.connectors ?? (body as { data?: unknown[] })?.data ?? []);
        const parsed: CatalogConnector[] = [];
        for (const item of list) {
          const r = CatalogConnectorSchema.safeParse(item);
          if (r.success) parsed.push(r.data);
        }
        this.cache = { at: Date.now(), data: parsed };
        return parsed;
      } catch (err) {
        // Serve stale catalog rather than failing a run when the service blips.
        if (this.cache) return this.cache.data;
        throw err;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  async findAction(connector: string, action: string): Promise<CatalogAction | undefined> {
    const cat = await this.catalog();
    return cat.find((c) => c.key === connector)?.actions.find((a) => a.key === action);
  }

  async execute(args: ExecuteArgs, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecuteResult> {
    try {
      const body = await this.http.request<unknown>("/execute", {
        method: "POST",
        body: args,
        timeoutMs: opts.timeoutMs ?? 90_000,
        // The connectors service retries idempotent actions itself; do not replay side effects here.
        retries: 0,
        signal: opts.signal,
      });
      const b = (body ?? {}) as Record<string, unknown>;
      if (typeof b.ok !== "boolean") return { ok: false, error: "connectors service returned an invalid response" };
      return { ok: b.ok, output: b.output, error: typeof b.error === "string" ? b.error : undefined, ...(typeof b.code === "string" ? { code: b.code } : {}) };
    } catch (err) {
      if (err instanceof HttpError && err.body && typeof err.body === "object" && "ok" in (err.body as object)) {
        const b = err.body as Record<string, unknown>;
        return { ok: false, output: b.output, error: typeof b.error === "string" ? b.error : err.message, ...(typeof b.code === "string" ? { code: b.code } : {}) };
      }
      return { ok: false, error: errorMessage(err) };
    }
  }
}
