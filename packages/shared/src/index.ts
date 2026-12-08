/**
 * @kazini/shared — the contract between Kazini services.
 * Zod schemas, types, permissions, job payloads and pricing helpers.
 * See docs/ARCHITECTURE.md. Change this file only with care: every service depends on it.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------
// Identity, roles, permissions
// ---------------------------------------------------------------------------
export const ROLES = ["owner", "admin", "manager", "member", "viewer"] as const;
export const Role = z.enum(ROLES);
export type Role = z.infer<typeof Role>;

export const PERMISSIONS = {
  "org.manage": ["owner", "admin"],
  "members.manage": ["owner", "admin"],
  /** Invoices, spend totals and the billing screen. */
  "billing.view": ["owner", "admin"],
  /** Any benefit or financial-value data: savings vs staff, human-equivalent cost, ROI, margins, markup, KES amounts. */
  "benefits.view": ["owner", "admin"],
  "audit.view": ["owner", "admin"],
  "catalog.manage": ["owner", "admin"],
  "hires.create": ["owner", "admin"],
  /** Ask an admin to hire an agent or division (hire_requests). Admins decide with hires.create. */
  "hires.request": ["owner", "admin", "manager", "member"],
  "hires.manage": ["owner", "admin", "manager"],
  "hires.assign": ["owner", "admin", "manager", "member"],
  "divisions.create": ["owner", "admin"],
  "divisions.run": ["owner", "admin", "manager", "member"],
  "workflows.edit": ["owner", "admin", "manager", "member"],
  "workflows.publish": ["owner", "admin", "manager"],
  "workflows.run": ["owner", "admin", "manager", "member"],
  "approvals.decide": ["owner", "admin", "manager"],
  "credentials.manage": ["owner", "admin"],
  "connections.own": ["owner", "admin", "manager", "member"],
  "connectors.generate": ["owner", "admin"],
  "read": ["owner", "admin", "manager", "member", "viewer"],
} as const satisfies Record<string, readonly Role[]>;
export type Permission = keyof typeof PERMISSIONS;

/**
 * Response keys that carry benefit or financial-value data. The api strips them (recursively) from
 * every /v1 response for roles without `benefits.view`, so the rule holds server-side for every
 * endpoint, not just the ones that were written with it in mind.
 */
export const FINANCIAL_KEY_PATTERN = /(kes$|_kes$|^kes|usd$|_usd$|cost|margin|markup|saving|humanequivalent|human_equivalent|hourssaved|hours_saved|^roi$|spend|invoice|charge)/i;
/**
 * User-authored payloads that are passed through as-is (a workflow graph, run input/output, connector
 * schemas). They are not platform financial data, and stripping keys inside them would corrupt a
 * graph that a member later saves back.
 */
export const OPAQUE_KEYS = new Set(["graph", "input", "output", "result", "config", "manifest", "inputSchema", "outputSchema", "systemPrompt", "content"]);
export function isFinancialKey(key: string): boolean { return FINANCIAL_KEY_PATTERN.test(key); }
/** Deep copy of `value` without financial keys (see FINANCIAL_KEY_PATTERN); OPAQUE_KEYS are copied untouched. */
export function stripFinancial<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => stripFinancial(v)) as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isFinancialKey(k)) continue;
      out[k] = OPAQUE_KEYS.has(k) ? v : stripFinancial(v);
    }
    return out as T;
  }
  return value;
}

export function can(role: Role, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}
export function permissionsFor(role: Role): Permission[] {
  return (Object.keys(PERMISSIONS) as Permission[]).filter((p) => can(role, p));
}

// ---------------------------------------------------------------------------
// Common
// ---------------------------------------------------------------------------
export const Uuid = z.string().uuid();
export const ApiError = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
});
export type ApiError = z.infer<typeof ApiError>;

export const ToolGrant = z.object({
  connector: z.string().min(1),
  action: z.string().min(1),
  credentialId: Uuid.optional(),
});
export type ToolGrant = z.infer<typeof ToolGrant>;

// ---------------------------------------------------------------------------
// Catalog & hiring
// ---------------------------------------------------------------------------
export const AgentCategory = z.enum([
  "research", "data", "finance", "risk", "customer", "marketing", "engineering", "operations", "legal", "language", "learning", "people", "network",
]);
export const AgentTemplate = z.object({
  id: Uuid,
  orgId: Uuid.nullable(),
  name: z.string(),
  title: z.string(),
  avatar: z.string().nullable(),
  summary: z.string(),
  skills: z.array(z.string()),
  systemPrompt: z.string(),
  defaultTools: z.array(ToolGrant),
  hourlyRateKes: z.number().nonnegative(),
  model: z.string(),
  category: AgentCategory,
  /** Capability flags: "gateway" (IDE API keys), "learner" (lesson mode on the task page). */
  features: z.array(z.string()).default([]),
  requiredConnections: z.array(z.string()).default([]),
  /** native = the Kazini agent loop; opencode = the OpenCode CLI as execution backend (ARCHITECTURE 33). */
  harness: z.enum(["native", "opencode", "handsfree"]).default("native"),
  evalScore: z.number().min(0).max(100).nullable(),
  evalReport: z.record(z.string(), z.unknown()).nullable(),
  version: z.number().int(),
  published: z.boolean(),
});
export type AgentTemplate = z.infer<typeof AgentTemplate>;

/** Harnesses an agent can be switched between (native agents have no workspace and cannot). */
export const SelectableHarness = z.enum(["opencode", "handsfree"]);
export const HARNESS_HELP = "Using a strong model? Choose Handsfree for better results at lower cost. Otherwise keep OpenCode.";
export const HARNESS_LABEL: Record<string, string> = { native: "Native", opencode: "OpenCode", handsfree: "Handsfree" };

export const HireStatus = z.enum(["active", "paused", "released"]);
export const CreateHireInput = z.object({
  templateId: Uuid,
  displayName: z.string().min(1).max(80).optional(),
  budgetCapKes: z.number().positive().max(10_000_000),
  toolGrants: z.array(ToolGrant).default([]),
  autoApprove: z.boolean().default(false),
  /** Which harness runs this agent. Default: the template's (OpenCode for the harness agents). Not allowed for native agents. */
  harness: z.enum(["opencode", "handsfree"]).optional(),
});
export type CreateHireInput = z.infer<typeof CreateHireInput>;

/** A non-admin asks for an agent (templateId) or a division (divisionTemplateId) to be hired. */
export const HireRequestStatus = z.enum(["pending", "approved", "declined", "cancelled"]);
export type HireRequestStatus = z.infer<typeof HireRequestStatus>;
export const CreateHireRequestInput = z.object({
  templateId: Uuid.optional(),
  divisionTemplateId: Uuid.optional(),
  reason: z.string().trim().min(10, "Tell an admin what the agent will do (10+ characters)").max(2000),
  hoursPerMonth: z.number().int().min(1).max(744),
  neededBy: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").optional(),
}).refine((r) => Boolean(r.templateId) !== Boolean(r.divisionTemplateId), { message: "Request exactly one agent (templateId) or division (divisionTemplateId)" });
export type CreateHireRequestInput = z.infer<typeof CreateHireRequestInput>;
export const DecideHireRequestInput = z.object({ note: z.string().trim().max(2000).optional() });
export const DeclineHireRequestInput = z.object({ note: z.string().trim().min(3, "Say why the request is declined").max(2000) });

export const AssignTaskInput = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(20_000).default(""),
  input: z.record(z.string(), z.unknown()).optional(),
});

// ---------------------------------------------------------------------------
// Divisions
// ---------------------------------------------------------------------------
export const DivisionRole = z.object({
  key: z.string().regex(/^[a-z0-9_-]{2,40}$/),
  title: z.string(),
  templateId: Uuid,
  reportsTo: z.string().nullable(), // role key of manager; null = lead
  responsibilities: z.string().default(""),
  hireId: Uuid.optional(), // filled when the division is staffed
});
export const DivisionStructure = z.object({ roles: z.array(DivisionRole).min(1) }).refine(
  (s) => s.roles.filter((r) => r.reportsTo === null).length === 1,
  { message: "A division needs exactly one lead (reportsTo: null)" },
);
export type DivisionStructure = z.infer<typeof DivisionStructure>;
export const CreateDivisionInput = z.object({
  templateId: Uuid.optional(),
  structure: DivisionStructure.optional(),
  name: z.string().min(1).max(100),
  goal: z.string().min(1).max(10_000),
  budgetCapKes: z.number().positive().max(50_000_000),
}).refine((d) => d.templateId || d.structure, { message: "templateId or structure required" });

// ---------------------------------------------------------------------------
// Runs, events, approvals
// ---------------------------------------------------------------------------
export const RunKind = z.enum(["agent", "division", "workflow"]);
export const RunStatus = z.enum([
  "queued", "running", "waiting_approval", "succeeded", "failed", "cancelled", "budget_exhausted",
]);
export type RunStatus = z.infer<typeof RunStatus>;
export const RunEventType = z.enum([
  "log", "llm_call", "tool_call", "tool_result", "delegation", "approval_requested", "approval_resolved",
  "node_started", "node_finished", "error", "message",
  "memory_retrieved", "memory_written", "memory_compacted",
]);
export const RunEvent = z.object({ type: RunEventType, data: z.record(z.string(), z.unknown()) });
export type RunEvent = z.infer<typeof RunEvent>;
export const TaskStatus = z.enum(["todo", "in_progress", "waiting_approval", "done", "failed", "cancelled"]);
export const ApprovalStatus = z.enum(["pending", "approved", "rejected", "expired"]);
export const DecideApprovalInput = z.object({
  decision: z.enum(["approve", "reject"]),
  comment: z.string().max(2000).optional(),
});

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------
export const NODE_TYPES = [
  "trigger.manual", "trigger.schedule", "trigger.webhook", "trigger.email",
  "connector.action", "http.request",
  "logic.if", "logic.switch", "logic.loop", "logic.merge", "logic.wait",
  "data.set", "code.js",
  "ai.agent", "ai.division",
  "human.approval", "output",
] as const;
export const NodeType = z.enum(NODE_TYPES);
export type NodeType = z.infer<typeof NodeType>;
export const WorkflowNode = z.object({
  id: z.string().min(1).max(64),
  type: NodeType,
  name: z.string().min(1).max(80),
  position: z.object({ x: z.number(), y: z.number() }),
  config: z.record(z.string(), z.unknown()).default({}),
});
export const WorkflowEdge = z.object({
  id: z.string().min(1).max(64),
  source: z.string(),
  target: z.string(),
  sourceHandle: z.string().optional(),
});
export const WorkflowGraph = z.object({
  nodes: z.array(WorkflowNode).max(500),
  edges: z.array(WorkflowEdge).max(2000),
}).superRefine((g, ctx) => {
  const ids = new Set(g.nodes.map((n) => n.id));
  if (ids.size !== g.nodes.length) ctx.addIssue({ code: "custom", message: "duplicate node ids" });
  for (const e of g.edges) {
    if (!ids.has(e.source) || !ids.has(e.target)) ctx.addIssue({ code: "custom", message: `edge ${e.id} references unknown node` });
  }
  if (g.nodes.filter((n) => n.type.startsWith("trigger.")).length > 1) {
    ctx.addIssue({ code: "custom", message: "a workflow can have at most one trigger" });
  }
});
export type WorkflowGraph = z.infer<typeof WorkflowGraph>;
export type WorkflowNode = z.infer<typeof WorkflowNode>;

// ---------------------------------------------------------------------------
// Queues (BullMQ) — payloads carry ids only, never secrets
// ---------------------------------------------------------------------------
export const QUEUES = { agentTask: "agent-task", divisionRun: "division-run", workflowRun: "workflow-run" } as const;
export const AgentTaskJob = z.object({ orgId: Uuid, runId: Uuid, hireId: Uuid, taskId: Uuid, resume: z.boolean().optional() });
export const DivisionRunJob = z.object({ orgId: Uuid, runId: Uuid, divisionId: Uuid, goal: z.string(), resume: z.boolean().optional() });
export const WorkflowRunJob = z.object({
  orgId: Uuid, runId: Uuid, workflowId: Uuid, version: z.number().int(), input: z.record(z.string(), z.unknown()).default({}),
  resume: z.boolean().optional(),
});
export type AgentTaskJob = z.infer<typeof AgentTaskJob>;
export type DivisionRunJob = z.infer<typeof DivisionRunJob>;
export type WorkflowRunJob = z.infer<typeof WorkflowRunJob>;

// ---------------------------------------------------------------------------
// Internal API payloads (runtime -> api)
// ---------------------------------------------------------------------------
export const INTERNAL_TOKEN_HEADER = "x-kz-internal-token";
export const UsageReport = z.object({
  orgId: Uuid, runId: Uuid, hireId: Uuid.optional(), divisionId: Uuid.optional(),
  model: z.string(), inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(),
  activeSeconds: z.number().nonnegative(),
});
export type UsageReport = z.infer<typeof UsageReport>;
export const UsageReportResult = z.object({ costUsd: z.number(), chargeKes: z.number(), budgetRemainingKes: z.number() });
export const RunUpdate = z.object({
  status: RunStatus.optional(), output: z.unknown().optional(), error: z.string().nullable().optional(),
  startedAt: z.string().datetime().optional(), finishedAt: z.string().datetime().optional(),
});
export const RunEventsInput = z.object({ events: z.array(RunEvent).min(1).max(200) });
export const InternalCreateTask = z.object({
  orgId: Uuid, divisionId: Uuid.nullable(), hireId: Uuid, parentTaskId: Uuid.nullable(), title: z.string(), description: z.string(),
});
export const InternalCreateApproval = z.object({
  orgId: Uuid, runId: Uuid, hireId: Uuid.optional(),
  action: z.object({ connector: z.string(), action: z.string(), input: z.unknown() }),
  reason: z.string(),
});
export const InternalCreateRun = z.object({
  orgId: Uuid, kind: RunKind, refId: Uuid, input: z.record(z.string(), z.unknown()).default({}), parentRunId: Uuid.optional(),
  taskTitle: z.string().optional(),
  /** Link the child run to an existing task (division delegation). */
  taskId: Uuid.optional(),
});

// ---------------------------------------------------------------------------
// Connectors
// ---------------------------------------------------------------------------
export const ConnectorAuthType = z.enum(["none", "api_key", "bearer", "basic", "oauth2", "custom"]);
export const ConnectorAction = z.object({
  key: z.string(), name: z.string(), description: z.string(),
  risk: z.enum(["low", "high"]),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
});
export const ConnectorManifest = z.object({
  key: z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}$/),
  name: z.string(), category: z.string(), icon: z.string().optional(), description: z.string(),
  auth: z.object({ type: ConnectorAuthType, fields: z.array(z.object({ key: z.string(), label: z.string(), secret: z.boolean() })).default([]) }),
  actions: z.array(ConnectorAction),
  /** Declarative HTTP definition for generated/custom connectors. */
  http: z.object({
    baseUrl: z.string().url(),
    actions: z.record(z.string(), z.object({
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
      path: z.string(),
      query: z.array(z.string()).default([]),
      body: z.enum(["json", "none"]).default("none"),
    })),
    authPlacement: z.object({ in: z.enum(["header", "query"]), name: z.string(), prefix: z.string().default("") }).optional(),
  }).optional(),
});
export type ConnectorManifest = z.infer<typeof ConnectorManifest>;
export const ExecuteRequest = z.object({
  connector: z.string(), action: z.string(), input: z.record(z.string(), z.unknown()).default({}),
  credential: z.object({ type: ConnectorAuthType, data: z.record(z.string(), z.string()) }).optional(),
  manifest: ConnectorManifest.optional(),
  orgId: Uuid, runId: Uuid.optional(),
});
export type ExecuteRequest = z.infer<typeof ExecuteRequest>;
export const ExecuteResponse = z.object({ ok: z.boolean(), output: z.unknown().optional(), error: z.string().optional() });

// ---------------------------------------------------------------------------
// Pricing (KES)
// ---------------------------------------------------------------------------
export interface PricingConfig { inputUsdPerMTok: number; outputUsdPerMTok: number; usdKes: number }
export function pricingFromEnv(env: Record<string, string | undefined> = process.env): PricingConfig {
  return {
    inputUsdPerMTok: Number(env.PRICE_INPUT_USD_PER_MTOK ?? 2),
    outputUsdPerMTok: Number(env.PRICE_OUTPUT_USD_PER_MTOK ?? 10),
    usdKes: Number(env.USD_KES_RATE ?? 129),
  };
}
export function tokenCostUsd(inputTokens: number, outputTokens: number, p: PricingConfig): number {
  return (inputTokens * p.inputUsdPerMTok + outputTokens * p.outputUsdPerMTok) / 1_000_000;
}
export function usdToKes(usd: number, p: PricingConfig): number { return usd * p.usdKes; }
/** Billable charge for active agent time at the hire's hourly rate, plus tenant markup. */
export function chargeKes(activeSeconds: number, hourlyRateKes: number, markupPct = 0): number {
  return round2((activeSeconds / 3600) * hourlyRateKes * (1 + markupPct / 100));
}
/**
 * Suggested hourly rate: expected tokens an agent burns per active hour, priced at
 * Sonnet rates, converted to KES, times a margin multiple to cover hosting and evals.
 */
export function suggestHourlyRateKes(
  p: PricingConfig, inputTokensPerHour = 600_000, outputTokensPerHour = 60_000, marginMultiple = 1.6,
): number {
  return Math.round(usdToKes(tokenCostUsd(inputTokensPerHour, outputTokensPerHour, p), p) * marginMultiple);
}
export function round2(n: number): number { return Math.round(n * 100) / 100; }

// ---------------------------------------------------------------------------
// Agent memory (ARCHITECTURE §14)
// ---------------------------------------------------------------------------
export const MemoryScope = z.enum(["org", "division", "hire", "user", "workflow"]);
export const MemoryStrategy = z.enum(["semantic", "preference", "summary", "episodic"]);
export const MemoryTrust = z.enum(["verified", "unverified"]);
export const MemoryStatus = z.enum(["active", "superseded", "deleted"]);
export const MemoryRole = z.enum(["system", "user", "assistant", "tool", "summary"]);
export type MemoryScope = z.infer<typeof MemoryScope>;
export type MemoryStrategy = z.infer<typeof MemoryStrategy>;

/** Namespace helpers: `hire/{id}`, `division/{id}`, `org/{id}`, `user/{id}`, `workflow/{id}`. */
export const MemoryNamespace = z.string().regex(/^(org|division|hire|user|workflow)\/[0-9a-f-]{36}$/);
export function memoryNamespace(scope: MemoryScope, id: string): string { return `${scope}/${id}`; }

export const MemoryEventInput = z.object({
  role: MemoryRole, content: z.string().max(200_000), tokenEstimate: z.number().int().nonnegative(),
});
export const InternalMemoryEvents = z.object({
  orgId: Uuid, sessionId: Uuid, hireId: Uuid.optional(), events: z.array(MemoryEventInput).min(1).max(200),
});
export const MemoryRecordInput = z.object({
  namespace: MemoryNamespace, scope: MemoryScope, scopeId: Uuid.nullable(), strategy: MemoryStrategy,
  content: z.string().min(1).max(4000),
  embedding: z.array(z.number()).optional(),
  importance: z.number().min(0).max(1).default(0.5),
  confidence: z.number().min(0).max(1).default(0.7),
  trust: MemoryTrust.default("unverified"),
  source: z.object({ runId: Uuid.optional(), eventSeq: z.number().int().optional(), kind: z.enum(["extracted", "explicit", "human"]) }),
});
export type MemoryRecordInput = z.infer<typeof MemoryRecordInput>;
export const InternalMemoryRecords = z.object({ orgId: Uuid, records: z.array(MemoryRecordInput).min(1).max(50) });
export const InternalMemoryRecordsResult = z.object({
  written: z.number().int(), merged: z.number().int(), superseded: z.number().int(),
  rejected: z.array(z.object({ index: z.number().int(), reason: z.string() })),
});
export const InternalMemorySearch = z.object({
  orgId: Uuid, namespaces: z.array(MemoryNamespace).min(1).max(20), query: z.string().min(1).max(4000),
  embedding: z.array(z.number()).optional(), topK: z.number().int().min(1).max(50).optional(),
  includeSession: Uuid.optional(),
});
export const MemorySearchResult = z.object({
  id: Uuid, namespace: z.string(), strategy: z.union([MemoryStrategy, z.literal("session")]), content: z.string(),
  score: z.number(), trust: MemoryTrust, createdAt: z.string(),
});
export type MemorySearchResult = z.infer<typeof MemorySearchResult>;
export const MemoryPolicy = z.object({
  enabled: z.boolean().default(true),
  shortTermTtlDays: z.number().int().min(1).max(3650).default(30),
  longTermTtlDays: z.number().int().min(1).max(3650).nullable().default(null),
  allowPersonalData: z.boolean().default(false),
});
export type MemoryPolicy = z.infer<typeof MemoryPolicy>;
export interface MemoryConfig {
  modelContextTokens: number; compactAtTokens: number; compactKeepTurns: number; topK: number;
  dedupeThreshold: number; recencyHalfLifeDays: number; embedDim: number; embeddingModel: string;
}
export function memoryConfigFromEnv(env: Record<string, string | undefined> = process.env): MemoryConfig {
  const ctx = Number(env.MODEL_CONTEXT_TOKENS ?? 200_000);
  return {
    modelContextTokens: ctx,
    compactAtTokens: Number(env.COMPACT_AT_TOKENS ?? Math.round(ctx * 0.6)),
    compactKeepTurns: Number(env.COMPACT_KEEP_TURNS ?? 6),
    topK: Number(env.MEMORY_TOP_K ?? 8),
    dedupeThreshold: Number(env.MEMORY_DEDUPE_THRESHOLD ?? 0.92),
    recencyHalfLifeDays: Number(env.MEMORY_RECENCY_HALF_LIFE_DAYS ?? 30),
    embedDim: Number(env.MEMORY_EMBED_DIM ?? 1024),
    embeddingModel: env.LITELLM_EMBEDDING_MODEL ?? "text-embedding-3-small",
  };
}
/** Rough token estimate (chars/4). Good enough for compaction thresholds. */
export function estimateTokens(text: string): number { return Math.ceil(text.length / 4); }
/**
 * Deterministic offline embedding (hashed bag of words, L2-normalised), used in fake/offline mode so
 * memory search works without a model. Same input -> same vector across services.
 */
export function fakeEmbedding(text: string, dim = 1024): number[] {
  const v = new Array<number>(dim).fill(0);
  for (const tok of text.toLowerCase().match(/[a-z0-9À-ɏ]+/g) ?? []) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) { h ^= tok.charCodeAt(i); h = Math.imul(h, 16777619); }
    const idx = (h >>> 0) % dim; v[idx] = (v[idx] ?? 0) + ((h & 1) ? 1 : -1) * (1 + Math.min(tok.length, 12) / 12);
  }
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
}

// ---------------------------------------------------------------------------
// Agent trail (ARCHITECTURE §15)
// ---------------------------------------------------------------------------
export const TRAIL_KINDS = [
  "run.started", "run.finished", "context.built", "llm.request", "llm.response", "decision",
  "tool.call", "tool.result", "approval.requested", "approval.decided", "ask.human", "ask.answered",
  "delegation.created", "delegation.completed", "memory.read", "memory.write", "memory.compacted",
  "policy.denied", "workflow.node", "trail.purged", "gateway.request", "run.blocked",
] as const;
export const TrailKind = z.enum(TRAIL_KINDS);
export type TrailKind = z.infer<typeof TrailKind>;
export const TrailActor = z.enum(["agent", "human", "system"]);
export const TrailEntryInput = z.object({
  runId: Uuid.nullable(), kind: TrailKind, actor: TrailActor,
  summary: z.string().max(500),
  data: z.record(z.string(), z.unknown()).default({}),
  /** Full prompts, tool inputs/outputs etc. Sealed (encrypted) by the api; only revealed to audit.view. */
  sensitive: z.record(z.string(), z.unknown()).optional(),
});
export type TrailEntryInput = z.infer<typeof TrailEntryInput>;
export const InternalTrailInput = z.object({ orgId: Uuid, entries: z.array(TrailEntryInput).min(1).max(500) });
export const POLICY_DENIAL_REASONS = [
  "tool_not_granted", "budget_exhausted", "approval_rejected", "sandbox_violation", "ssrf_blocked",
  "memory_rejected", "credential_mismatch", "max_steps_reached", "cancelled",
] as const;

// ---------------------------------------------------------------------------
// IDE gateway (ARCHITECTURE §18)
// ---------------------------------------------------------------------------
export const GATEWAY_KEY_PREFIX = "kzk_";
export const GatewayPolicy = z.object({
  /** Empty = any model the gateway is configured with. */
  allowedModels: z.array(z.string().min(1).max(120)).max(50).default([]),
  /** Prompt screening for secrets and personal data. */
  screening: z.enum(["off", "block", "redact"]).default("off"),
  maxTokens: z.number().int().min(1).max(200_000).default(8192),
  /** Applied to new keys that are created without their own allowlist. Empty = any address. */
  defaultIpAllowlist: z.array(z.string().min(1).max(64)).max(20).default([]),
}).strict();
export type GatewayPolicy = z.infer<typeof GatewayPolicy>;
export const CreateGatewayKeyInput = z.object({
  label: z.string().max(80).default(""),
  ipAllowlist: z.array(z.string().max(64)).max(20).default([]),
  rateLimitPerMin: z.number().int().min(1).max(6000).default(60),
});
export const RotateGatewayKeyInput = z.object({
  /** Minutes the old key keeps working. 0 = revoke immediately. */
  graceMinutes: z.number().int().min(0).max(1440).default(60),
});
export const UpdateGatewayKeyInput = z.object({
  label: z.string().max(80).optional(),
  ipAllowlist: z.array(z.string().max(64)).max(20).optional(),
  rateLimitPerMin: z.number().int().min(1).max(6000).optional(),
});
export * from "./memory-guard.js";
