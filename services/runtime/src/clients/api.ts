/**
 * Typed client for the api's /internal surface (ARCHITECTURE.md §9).
 *
 * The run-context response shape is not pinned down in @kazini/shared, so it is defined here
 * (RunContextSchema) and parsed leniently: unknown keys pass through, numeric columns may arrive
 * as strings (Postgres numeric) and are coerced.
 */
import { z } from "zod";
import {
  RunStatus,
  ToolGrant,
  type RunEvent,
  type UsageReport,
  type MemoryRecordInput,
} from "@kazini/shared";
import { InternalHttp, HttpError } from "./http.js";
import type { TrailEntry } from "../trail.js";

const num = z.coerce.number();
const optNum = z.preprocess((v) => (v === null || v === undefined || v === "" ? undefined : v), z.coerce.number().optional());
const json = z.unknown();

export const HireContextSchema = z
  .object({
    id: z.string(),
    displayName: z.string().default("Agent"),
    status: z.string().default("active"),
    templateId: z.string().nullish(),
    title: z.string().nullish(),
    systemPrompt: z.string().default(""),
    model: z.string().nullish(),
    hourlyRateKes: optNum,
    toolGrants: z.array(ToolGrant).default([]),
    autoApprove: z.boolean().default(false),
    budgetCapKes: optNum,
    spentKes: optNum,
    budgetRemainingKes: optNum,
    skills: z.array(z.string()).nullish(),
    roleKey: z.string().nullish(),
    /** Execution backend of the hire's template (ARCHITECTURE 33). */
    harness: z.enum(["native", "opencode", "handsfree"]).default("native"),
    /** Set for imported (external, untrusted) agents: what to call and how far to trust it. */
    imported: z
      .object({
        type: z.string(),
        connector: z.string(),
        config: z.record(z.string(), z.unknown()).default({}),
        credentialId: z.string().nullish(),
        risk: z.enum(["low", "high"]).catch("high"),
        dataAccess: z.array(z.string()).default([]),
      })
      .nullish(),
    template: z
      .object({
        name: z.string().nullish(),
        title: z.string().nullish(),
        systemPrompt: z.string().nullish(),
        model: z.string().nullish(),
        hourlyRateKes: optNum,
        skills: z.array(z.string()).nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough()
  .transform((h) => ({
    ...h,
    // Accept the template either flattened onto the hire or nested under `template`.
    systemPrompt: h.systemPrompt || h.template?.systemPrompt || "",
    model: h.model || h.template?.model || null,
    title: h.title || h.template?.title || null,
    hourlyRateKes: h.hourlyRateKes ?? h.template?.hourlyRateKes,
    skills: h.skills ?? h.template?.skills ?? [],
    budgetRemainingKes:
      h.budgetRemainingKes ?? (h.budgetCapKes !== undefined ? h.budgetCapKes - (h.spentKes ?? 0) : undefined),
  }));
export type HireContext = z.infer<typeof HireContextSchema>;

export const DivisionRoleContextSchema = z
  .object({
    key: z.string(),
    title: z.string(),
    templateId: z.string().nullish(),
    reportsTo: z.string().nullable().default(null),
    responsibilities: z.string().default(""),
    hireId: z.string().nullish(),
  })
  .passthrough();

export const DivisionContextSchema = z
  .object({
    id: z.string(),
    name: z.string().default("Division"),
    goal: z.string().default(""),
    status: z.string().default("active"),
    budgetCapKes: optNum,
    spentKes: optNum,
    budgetRemainingKes: optNum,
    leadHireId: z.string().nullish(),
    structure: z.object({ roles: z.array(DivisionRoleContextSchema).default([]) }).passthrough().default({ roles: [] }),
    hires: z.array(HireContextSchema).default([]),
  })
  .passthrough()
  .transform((d) => ({
    ...d,
    budgetRemainingKes:
      d.budgetRemainingKes ?? (d.budgetCapKes !== undefined ? d.budgetCapKes - (d.spentKes ?? 0) : undefined),
  }));
export type DivisionContext = z.infer<typeof DivisionContextSchema>;

export const RunInfoSchema = z
  .object({
    id: z.string(),
    orgId: z.string().nullish(),
    kind: z.string().nullish(),
    refId: z.string().nullish(),
    taskId: z.string().nullish(),
    parentRunId: z.string().nullish(),
    status: RunStatus,
    input: json.default({}),
    output: json.nullish(),
    error: z.string().nullish(),
  })
  .passthrough();
export type RunInfo = z.infer<typeof RunInfoSchema>;

export const RunContextSchema = z
  .object({
    org: z
      .object({ id: z.string(), name: z.string().nullish(), markupPct: optNum, kind: z.string().nullish() })
      .passthrough()
      .nullish(),
    run: RunInfoSchema,
    task: z
      .object({
        id: z.string(),
        title: z.string().default(""),
        description: z.string().default(""),
        status: z.string().nullish(),
        result: json.nullish(),
        divisionId: z.string().nullish(),
        parentTaskId: z.string().nullish(),
        hireId: z.string().nullish(),
      })
      .passthrough()
      .nullish(),
    hire: HireContextSchema.nullish(),
    /** Connections the hire's template requires, and which are missing for the requesting user. */
    connections: z.object({ required: z.array(z.string()).default([]), missing: z.array(z.string()).default([]) }).nullish(),
    division: DivisionContextSchema.nullish(),
    workflow: z
      .object({ id: z.string(), name: z.string().nullish(), version: optNum, graph: json })
      .passthrough()
      .nullish(),
    memory: z
      .object({
        enabled: z.boolean().default(false),
        namespaces: z.array(z.string()).default([]),
        policy: z.record(z.string(), z.unknown()).nullish(),
        /** Optional: api may pin the short-term session (e.g. division run id for members). */
        sessionId: z.string().nullish(),
        userId: z.string().nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();
export type RunContext = z.infer<typeof RunContextSchema>;

export const ApprovalInfoSchema = z
  .object({
    status: z.enum(["pending", "approved", "rejected", "expired"]),
    comment: z.string().nullish(),
  })
  .passthrough();
export type ApprovalInfo = z.infer<typeof ApprovalInfoSchema>;

export interface CreateRunInput {
  orgId: string;
  kind: "agent" | "division" | "workflow";
  refId: string;
  input: Record<string, unknown>;
  parentRunId?: string;
  taskTitle?: string;
  /** Extension: link the child run to an already-created task (division delegation). */
  taskId?: string;
}

export interface RunPatch {
  status?: z.infer<typeof RunStatus>;
  output?: unknown;
  error?: string | null;
  startedAt?: string;
  finishedAt?: string;
}

export interface Credential {
  type: "none" | "api_key" | "bearer" | "basic" | "oauth2" | "custom";
  data: Record<string, string>;
}

/** Interface so executors can be tested against in-memory fakes as well as over HTTP. */
export interface InternalApi {
  getRunContext(runId: string): Promise<RunContext>;
  getRunStatus(runId: string): Promise<RunInfo>;
  patchRun(runId: string, patch: RunPatch): Promise<void>;
  postEvents(runId: string, events: RunEvent[]): Promise<void>;
  reportUsage(report: UsageReport): Promise<{ budgetRemainingKes: number; costUsd?: number; chargeKes?: number }>;
  saveArtifact(runId: string, a: { kind: string; name: string; content: string }): Promise<{ id: string; version: number }>;
  loadArtifact(orgId: string, id: string): Promise<{ id: string; kind: string; name: string; version: number; content: string }>;
  /** Desktop Link bridge: the api enforces permissions, folder grants and prompts, and talks to the paired computer. */
  desktopExec(input: { orgId: string; hireId: string; runId: string | null; tool: string; args: Record<string, unknown> }): Promise<Record<string, unknown> & { ok?: boolean }>;
  createTask(input: {
    orgId: string;
    divisionId: string | null;
    hireId: string;
    parentTaskId: string | null;
    title: string;
    description: string;
  }): Promise<{ taskId: string }>;
  patchTask(taskId: string, patch: { status: string; result?: unknown }): Promise<void>;
  createApproval(input: {
    orgId: string;
    runId: string;
    hireId?: string;
    action: { connector: string; action: string; input: unknown };
    reason: string;
  }): Promise<{ approvalId: string }>;
  getApproval(approvalId: string): Promise<ApprovalInfo>;
  /** `connector` = the connector the secret will be handed to; the api refuses a mismatch. */
  getCredential(credentialId: string, orgId: string, connector?: string, runId?: string): Promise<Credential>;
  /** The connection this run's requester should use for a connector (own first, then org-shared), or null. */
  resolveConnection(runId: string, orgId: string, connector: string): Promise<string | null>;
  createRun(input: CreateRunInput): Promise<{ runId: string }>;
  appendMemoryEvents(input: {
    orgId: string;
    sessionId: string;
    hireId?: string;
    events: Array<{ role: "system" | "user" | "assistant" | "tool" | "summary"; content: string; tokenEstimate: number }>;
  }): Promise<void>;
  searchMemory(input: {
    orgId: string;
    namespaces: string[];
    query: string;
    topK?: number;
    includeSession?: string;
  }): Promise<MemoryHit[]>;
  writeMemoryRecords(input: { orgId: string; records: MemoryRecordInput[] }): Promise<MemoryWriteResult>;
  /** Agent trail batch (§15.3). The caller supplies the idempotency key and handles retries. */
  postTrail(input: { orgId: string; entries: TrailEntry[] }, idempotencyKey: string): Promise<{ written: number; firstSeq: number | null; lastSeq: number | null }>;
}

export interface MemoryHit {
  id: string;
  namespace: string;
  strategy: string;
  content: string;
  score: number;
  trust: "verified" | "unverified";
  createdAt: string;
}

export interface MemoryWriteResult {
  written: number;
  merged: number;
  superseded: number;
  rejected: Array<{ index?: number; reason: string }>;
}

export class ApiClient implements InternalApi {
  private readonly http: InternalHttp;
  /** null = unknown, false = api has no GET /internal/runs/:id, fall back to /context. */
  private statusEndpoint: boolean | null = null;

  constructor(baseUrl: string, token: string, opts?: { timeoutMs?: number; retries?: number }) {
    this.http = new InternalHttp(baseUrl, token, { timeoutMs: opts?.timeoutMs ?? 30_000, retries: opts?.retries ?? 3 });
  }

  async getRunContext(runId: string): Promise<RunContext> {
    const body = await this.http.request(`/internal/runs/${enc(runId)}/context`);
    return RunContextSchema.parse(unwrap(body));
  }

  async getRunStatus(runId: string): Promise<RunInfo> {
    if (this.statusEndpoint !== false) {
      try {
        const body = await this.http.request(`/internal/runs/${enc(runId)}`, { retries: 2 });
        this.statusEndpoint = true;
        const b = unwrap(body) as Record<string, unknown>;
        return RunInfoSchema.parse(b && typeof b === "object" && "run" in b ? b.run : b);
      } catch (err) {
        if (!(err instanceof HttpError && (err.status === 404 || err.status === 405)) || this.statusEndpoint === true) throw err;
        this.statusEndpoint = false;
      }
    }
    return (await this.getRunContext(runId)).run;
  }

  async patchRun(runId: string, patch: RunPatch): Promise<void> {
    await this.http.request(`/internal/runs/${enc(runId)}`, { method: "PATCH", body: patch });
  }

  async postEvents(runId: string, events: RunEvent[]): Promise<void> {
    for (let i = 0; i < events.length; i += 200) {
      await this.http.request(`/internal/runs/${enc(runId)}/events`, { method: "POST", body: { events: events.slice(i, i + 200) } });
    }
  }

  async reportUsage(report: UsageReport) {
    const body = unwrap(await this.http.request("/internal/usage", { method: "POST", body: report })) as Record<string, unknown>;
    const remaining = Number(body?.budgetRemainingKes);
    return {
      budgetRemainingKes: Number.isFinite(remaining) ? remaining : Number.POSITIVE_INFINITY,
      costUsd: body?.costUsd === undefined ? undefined : Number(body.costUsd),
      chargeKes: body?.chargeKes === undefined ? undefined : Number(body.chargeKes),
    };
  }

  async saveArtifact(runId: string, a: { kind: string; name: string; content: string }) {
    const body = unwrap(await this.http.request(`/internal/runs/${enc(runId)}/artifacts`, { method: "POST", body: a })) as { artifact: { id: string; version: number } };
    return { id: body.artifact.id, version: body.artifact.version };
  }

  async desktopExec(input: { orgId: string; hireId: string; runId: string | null; tool: string; args: Record<string, unknown> }) {
    return (await this.http.request("/internal/devices/exec", { method: "POST", body: input, timeoutMs: 150_000, retries: 0 })) as Record<string, unknown> & { ok?: boolean };
  }

  async loadArtifact(orgId: string, id: string) {
    const body = unwrap(await this.http.request(`/internal/artifacts/${enc(id)}?orgId=${enc(orgId)}`)) as { artifact: { id: string; kind: string; name: string; version: number; content: string } };
    return body.artifact;
  }

  async createTask(input: Parameters<InternalApi["createTask"]>[0]) {
    const body = unwrap(await this.http.request("/internal/tasks", { method: "POST", body: input })) as Record<string, unknown>;
    const taskId = (body?.taskId ?? body?.id) as string | undefined;
    if (!taskId) throw new Error("api did not return taskId");
    return { taskId };
  }

  async patchTask(taskId: string, patch: { status: string; result?: unknown }) {
    await this.http.request(`/internal/tasks/${enc(taskId)}`, { method: "PATCH", body: patch });
  }

  async createApproval(input: Parameters<InternalApi["createApproval"]>[0]) {
    const body = unwrap(await this.http.request("/internal/approvals", { method: "POST", body: input })) as Record<string, unknown>;
    const approvalId = (body?.approvalId ?? body?.id) as string | undefined;
    if (!approvalId) throw new Error("api did not return approvalId");
    return { approvalId };
  }

  async getApproval(approvalId: string) {
    return ApprovalInfoSchema.parse(unwrap(await this.http.request(`/internal/approvals/${enc(approvalId)}`)));
  }

  async resolveConnection(runId: string, orgId: string, connector: string): Promise<string | null> {
    const body = unwrap(await this.http.request(`/internal/runs/${enc(runId)}/connection`, { query: { orgId, connector } })) as Record<string, unknown>;
    return typeof body?.credentialId === "string" ? body.credentialId : null;
  }

  async getCredential(credentialId: string, orgId: string, connector?: string, runId?: string): Promise<Credential> {
    const body = unwrap(
      await this.http.request(`/internal/credentials/${enc(credentialId)}`, { query: { orgId, ...(connector ? { connector } : {}), ...(runId ? { runId } : {}) } }),
    ) as Record<string, unknown>;
    const cred = (body?.credential ?? body) as Record<string, unknown>;
    const type = String(cred?.type ?? "custom");
    const data = (cred?.data ?? {}) as Record<string, unknown>;
    return {
      type: (["none", "api_key", "bearer", "basic", "oauth2", "custom"].includes(type) ? type : "custom") as Credential["type"],
      data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)])),
    };
  }

  async createRun(input: CreateRunInput) {
    const body = unwrap(await this.http.request("/internal/runs", { method: "POST", body: input })) as Record<string, unknown>;
    const runId = (body?.runId ?? body?.id) as string | undefined;
    if (!runId) throw new Error("api did not return runId");
    return { runId };
  }

  async appendMemoryEvents(input: Parameters<InternalApi["appendMemoryEvents"]>[0]) {
    for (let i = 0; i < input.events.length; i += 200) {
      await this.http.request("/internal/memory/events", { method: "POST", body: { ...input, events: input.events.slice(i, i + 200) } });
    }
  }

  async searchMemory(input: Parameters<InternalApi["searchMemory"]>[0]): Promise<MemoryHit[]> {
    const body = unwrap(await this.http.request("/internal/memory/search", { method: "POST", body: input })) as Record<string, unknown>;
    const results = Array.isArray(body?.results) ? body.results : Array.isArray(body) ? body : [];
    return (results as Record<string, unknown>[])
      .filter((r) => r && typeof r.id === "string" && typeof r.content === "string")
      .map((r) => ({
        id: String(r.id),
        namespace: String(r.namespace ?? ""),
        strategy: String(r.strategy ?? "semantic"),
        content: String(r.content),
        score: Number(r.score ?? 0),
        trust: r.trust === "verified" ? "verified" : "unverified",
        createdAt: String(r.createdAt ?? ""),
      }));
  }

  async writeMemoryRecords(input: { orgId: string; records: MemoryRecordInput[] }): Promise<MemoryWriteResult> {
    const body = unwrap(await this.http.request("/internal/memory/records", { method: "POST", body: input })) as Record<string, unknown>;
    return {
      written: Number(body?.written ?? 0),
      merged: Number(body?.merged ?? 0),
      superseded: Number(body?.superseded ?? 0),
      rejected: Array.isArray(body?.rejected) ? (body.rejected as MemoryWriteResult["rejected"]) : [],
    };
  }

  async postTrail(input: { orgId: string; entries: TrailEntry[] }, idempotencyKey: string) {
    const body = unwrap(await this.http.request("/internal/trail", { method: "POST", body: input, retries: 0, idempotencyKey, timeoutMs: 30_000 })) as Record<string, unknown>;
    return { written: Number(body?.written ?? 0), firstSeq: body?.firstSeq == null ? null : Number(body.firstSeq), lastSeq: body?.lastSeq == null ? null : Number(body.lastSeq) };
  }
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

/** Accept either a bare object or `{ data: ... }` envelopes. */
function unwrap(body: unknown): unknown {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const keys = Object.keys(body);
    if (keys.length === 1 && keys[0] === "data") return (body as { data: unknown }).data;
  }
  return body;
}
