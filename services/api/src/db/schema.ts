/**
 * Drizzle table definitions. The SQL in /migrations is the source of truth for DDL, RLS and grants;
 * this file mirrors it for type-safe queries.
 */
import {
  bigint, boolean, integer, jsonb, numeric, pgTable, primaryKey, real, text, timestamp, uuid, vector,
} from "drizzle-orm/pg-core";
import type { ToolGrant } from "@kazini/shared";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const money = (name: string) => numeric(name, { precision: 14, scale: 2, mode: "number" });
const common = {
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
};

export const orgs = pgTable("orgs", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  kind: text("kind").$type<"internal" | "external">().notNull(),
  markupPct: numeric("markup_pct", { precision: 6, scale: 2, mode: "number" }).notNull().default(0),
  currency: text("currency").notNull().default("KES"),
  settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
  ...common,
});

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull(),
  name: text("name").notNull().default(""),
  passwordHash: text("password_hash"),
  platformAdmin: boolean("platform_admin").notNull().default(false),
  mfaSecret: text("mfa_secret"),
  disabled: boolean("disabled").notNull().default(false),
  ...common,
});

export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  tokenHash: text("token_hash").notNull(),
  orgId: uuid("org_id"),
  csrfHash: text("csrf_hash").notNull(),
  expiresAt: ts("expires_at").notNull(),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
  ip: text("ip"),
  userAgent: text("user_agent"),
  ...common,
});

export const memberships = pgTable("memberships", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  userId: uuid("user_id").notNull(),
  role: text("role").$type<"owner" | "admin" | "manager" | "member" | "viewer">().notNull(),
  ...common,
});

export const invitations = pgTable("invitations", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  email: text("email").notNull(),
  role: text("role").$type<"owner" | "admin" | "manager" | "member" | "viewer">().notNull(),
  tokenHash: text("token_hash").notNull(),
  invitedBy: uuid("invited_by"),
  expiresAt: ts("expires_at").notNull(),
  acceptedAt: ts("accepted_at"),
  ...common,
});

export interface ImportSourceRecord {
  type: "a2a" | "mcp" | "openai" | "webhook" | "agentcore" | "copilot-studio" | "vertex" | "agentspace";
  /** Non-secret connector input (URLs, model, tool name...). Secrets live in the vault. */
  config: Record<string, unknown>;
  test?: { at: string; ok: boolean; error?: string; described?: { protocol: string; name: string; description: string; skills: string[]; details: Record<string, unknown> } } | null;
}

export const agentTemplates = pgTable("agent_templates", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id"),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  title: text("title").notNull(),
  avatar: text("avatar"),
  summary: text("summary").notNull().default(""),
  skills: text("skills").array().notNull().default([]),
  systemPrompt: text("system_prompt").notNull(),
  defaultTools: jsonb("default_tools").$type<ToolGrant[]>().notNull().default([]),
  hourlyRateKes: numeric("hourly_rate_kes", { precision: 12, scale: 2, mode: "number" }).notNull(),
  model: text("model").notNull(),
  category: text("category").notNull(),
  features: text("features").array().notNull().default([]),
  /** Connector keys the agent needs; "a|b" means any one of them. Checked per requesting user before a run. */
  requiredConnections: text("required_connections").array().notNull().default([]),
  /** Execution backend: native agent loop or the OpenCode CLI. */
  harness: text("harness").$type<"native" | "opencode" | "handsfree">().notNull().default("native"),
  /** native = runs on the platform; imported = wraps an external agent (untrusted). */
  kind: text("kind").$type<"native" | "imported">().notNull().default("native"),
  importSource: jsonb("import_source").$type<ImportSourceRecord | null>(),
  importCredentialId: uuid("import_credential_id"),
  /** high = every run needs a human approval before the external agent is called. */
  risk: text("risk").$type<"low" | "high">().notNull().default("low"),
  /** What the external agent may be given besides the task text: "memory" (retrieved org memory). */
  dataAccess: text("data_access").array().notNull().default([]),
  evalScore: numeric("eval_score", { precision: 5, scale: 2, mode: "number" }),
  evalReport: jsonb("eval_report").$type<Record<string, unknown> | null>(),
  version: integer("version").notNull().default(1),
  published: boolean("published").notNull().default(true),
  ...common,
});

export interface StructureRole {
  key: string; title: string; templateId: string; reportsTo: string | null; responsibilities: string; hireId?: string;
}
export interface Structure { roles: StructureRole[] }

export const divisionTemplates = pgTable("division_templates", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id"),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  summary: text("summary").notNull().default(""),
  structure: jsonb("structure").$type<Structure>().notNull(),
  defaultBudgetKes: money("default_budget_kes").notNull().default(0),
  showcase: boolean("showcase").notNull().default(false),
  ...common,
});

export const divisions = pgTable("divisions", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  templateId: uuid("template_id"),
  name: text("name").notNull(),
  goal: text("goal").notNull().default(""),
  status: text("status").$type<"active" | "paused" | "completed" | "disbanded">().notNull().default("active"),
  budgetCapKes: money("budget_cap_kes").notNull(),
  spentKes: money("spent_kes").notNull().default(0),
  structure: jsonb("structure").$type<Structure>().notNull(),
  leadHireId: uuid("lead_hire_id"),
  createdBy: uuid("created_by"),
  ...common,
});

export const hires = pgTable("hires", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  templateId: uuid("template_id").notNull(),
  divisionId: uuid("division_id"),
  hiredBy: uuid("hired_by"),
  displayName: text("display_name").notNull(),
  status: text("status").$type<"active" | "paused" | "released">().notNull().default("active"),
  hourlyRateKes: numeric("hourly_rate_kes", { precision: 12, scale: 2, mode: "number" }).notNull(),
  budgetCapKes: money("budget_cap_kes").notNull(),
  spentKes: money("spent_kes").notNull().default(0),
  activeSeconds: money("active_seconds").notNull().default(0),
  toolGrants: jsonb("tool_grants").$type<ToolGrant[]>().notNull().default([]),
  autoApprove: boolean("auto_approve").notNull().default(false),
  /** Overrides the template's harness for this agent (opencode | handsfree). NULL = the template's. */
  harness: text("harness").$type<"opencode" | "handsfree">(),
  rating: numeric("rating", { precision: 3, scale: 2, mode: "number" }),
  notes: text("notes"),
  ...common,
});

export type TaskStatusT = "todo" | "in_progress" | "waiting_approval" | "done" | "failed" | "cancelled";
export const tasks = pgTable("tasks", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  divisionId: uuid("division_id"),
  hireId: uuid("hire_id"),
  parentTaskId: uuid("parent_task_id"),
  title: text("title").notNull(),
  description: text("description").notNull().default(""),
  status: text("status").$type<TaskStatusT>().notNull().default("todo"),
  result: jsonb("result").$type<unknown>(),
  createdByUserId: uuid("created_by_user_id"),
  createdByHireId: uuid("created_by_hire_id"),
  ...common,
});

export type RunKindT = "agent" | "division" | "workflow";
export type RunStatusT = "queued" | "running" | "waiting_approval" | "succeeded" | "failed" | "cancelled" | "budget_exhausted";
export const runs = pgTable("runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  kind: text("kind").$type<RunKindT>().notNull(),
  refId: uuid("ref_id").notNull(),
  taskId: uuid("task_id"),
  parentRunId: uuid("parent_run_id"),
  workflowVersion: integer("workflow_version"),
  status: text("status").$type<RunStatusT>().notNull().default("queued"),
  input: jsonb("input").$type<Record<string, unknown>>().notNull().default({}),
  output: jsonb("output").$type<unknown>(),
  error: text("error"),
  startedAt: ts("started_at"),
  finishedAt: ts("finished_at"),
  activeSeconds: money("active_seconds").notNull().default(0),
  costUsd: numeric("cost_usd", { precision: 14, scale: 6, mode: "number" }).notNull().default(0),
  chargeKes: money("charge_kes").notNull().default(0),
  eventSeq: integer("event_seq").notNull().default(0),
  memorySeq: integer("memory_seq").notNull().default(0),
  triggeredBy: uuid("triggered_by"),
  ...common,
});

export const runEvents = pgTable("run_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  runId: uuid("run_id").notNull(),
  seq: integer("seq").notNull(),
  type: text("type").notNull(),
  data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
  at: ts("at").notNull().defaultNow(),
  ...common,
});

export const approvals = pgTable("approvals", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  runId: uuid("run_id").notNull(),
  requestedByHireId: uuid("requested_by_hire_id"),
  action: jsonb("action").$type<{ connector: string; action: string; input: unknown }>().notNull(),
  reason: text("reason").notNull().default(""),
  status: text("status").$type<"pending" | "approved" | "rejected" | "expired">().notNull().default("pending"),
  decidedBy: uuid("decided_by"),
  decidedAt: ts("decided_at"),
  comment: text("comment"),
  ...common,
});

export interface TriggerSpec { type: "manual" | "schedule" | "webhook" | "email"; config?: Record<string, unknown> }
export const workflows = pgTable("workflows", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  status: text("status").$type<"draft" | "active" | "archived">().notNull().default("draft"),
  graph: jsonb("graph").$type<{ nodes: unknown[]; edges: unknown[] }>().notNull(),
  trigger: jsonb("trigger").$type<TriggerSpec>().notNull(),
  version: integer("version").notNull().default(0),
  createdBy: uuid("created_by"),
  ...common,
});

export const workflowVersions = pgTable("workflow_versions", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  workflowId: uuid("workflow_id").notNull(),
  version: integer("version").notNull(),
  graph: jsonb("graph").$type<{ nodes: unknown[]; edges: unknown[] }>().notNull(),
  trigger: jsonb("trigger").$type<TriggerSpec>().notNull(),
  publishedBy: uuid("published_by"),
  ...common,
});

export const credentials = pgTable("credentials", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  name: text("name").notNull(),
  connector: text("connector").notNull(),
  type: text("type").$type<"api_key" | "oauth2" | "basic" | "bearer" | "custom">().notNull(),
  ciphertext: text("ciphertext").notNull(),
  iv: text("iv").notNull(),
  tag: text("tag").notNull(),
  keyId: text("key_id").notNull(),
  maskedHint: text("masked_hint").notNull(),
  scope: text("scope").$type<"org" | "user">().notNull().default("org"),
  createdBy: uuid("created_by"),
  ...common,
});

export const usageEvents = pgTable("usage_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  runId: uuid("run_id").notNull(),
  hireId: uuid("hire_id"),
  divisionId: uuid("division_id"),
  model: text("model").notNull(),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  costUsd: numeric("cost_usd", { precision: 14, scale: 6, mode: "number" }).notNull().default(0),
  activeSeconds: money("active_seconds").notNull().default(0),
  chargeKes: money("charge_kes").notNull().default(0),
  at: ts("at").notNull().defaultNow(),
  ...common,
});

export const invoices = pgTable("invoices", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  periodStart: ts("period_start").notNull(),
  periodEnd: ts("period_end").notNull(),
  totalKes: money("total_kes").notNull().default(0),
  lines: jsonb("lines").$type<unknown[]>().notNull().default([]),
  status: text("status").$type<"draft" | "issued" | "paid">().notNull().default("draft"),
  ...common,
});

export const auditLogs = pgTable("audit_logs", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id"),
  actorUserId: uuid("actor_user_id"),
  actorHireId: uuid("actor_hire_id"),
  action: text("action").notNull(),
  targetType: text("target_type"),
  targetId: text("target_id"),
  ip: text("ip"),
  data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
  at: ts("at").notNull().defaultNow(),
  ...common,
});

export const webhookTriggers = pgTable("webhook_triggers", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  workflowId: uuid("workflow_id").notNull(),
  secretHash: text("secret_hash").notNull(),
  pathToken: text("path_token").notNull(),
  ...common,
});

export const customConnectors = pgTable("custom_connectors", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  key: text("key").notNull(),
  manifest: jsonb("manifest").$type<Record<string, unknown>>().notNull(),
  createdBy: uuid("created_by"),
  ...common,
});

export const memoryEvents = pgTable("memory_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  sessionId: uuid("session_id").notNull(),
  hireId: uuid("hire_id"),
  role: text("role").$type<"system" | "user" | "assistant" | "tool" | "summary">().notNull(),
  content: text("content").notNull(),
  tokenEstimate: integer("token_estimate").notNull().default(0),
  seq: integer("seq").notNull(),
  expiresAt: ts("expires_at").notNull(),
  ...common,
});

export interface MemorySource { runId?: string; eventSeq?: number; kind: "extracted" | "explicit" | "human"; userId?: string }
export const memoryRecords = pgTable("memory_records", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  namespace: text("namespace").notNull(),
  scope: text("scope").$type<"org" | "division" | "hire" | "user" | "workflow">().notNull(),
  scopeId: uuid("scope_id"),
  strategy: text("strategy").$type<"semantic" | "preference" | "summary" | "episodic">().notNull(),
  content: text("content").notNull(),
  embedding: vector("embedding", { dimensions: 1024 }),
  importance: real("importance").notNull().default(0.5),
  confidence: real("confidence").notNull().default(0.7),
  trust: text("trust").$type<"verified" | "unverified">().notNull().default("unverified"),
  source: jsonb("source").$type<MemorySource>().notNull(),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  status: text("status").$type<"active" | "superseded" | "deleted">().notNull().default("active"),
  supersededBy: uuid("superseded_by"),
  expiresAt: ts("expires_at"),
  deletedAt: ts("deleted_at"),
  lastAccessedAt: ts("last_accessed_at"),
  accessCount: integer("access_count").notNull().default(0),
  ...common,
});

// ---- 0006: hire requests, SSO identities, SSO state ----
export const hireRequests = pgTable("hire_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  requestedBy: uuid("requested_by"),
  templateId: uuid("template_id"),
  divisionTemplateId: uuid("division_template_id"),
  reason: text("reason").notNull(),
  hoursPerMonth: integer("hours_per_month").notNull(),
  neededBy: text("needed_by"),
  status: text("status").$type<"pending" | "approved" | "declined" | "cancelled">().notNull().default("pending"),
  decidedBy: uuid("decided_by"),
  decidedAt: ts("decided_at"),
  decisionNote: text("decision_note"),
  hireId: uuid("hire_id"),
  divisionId: uuid("division_id"),
  ...common,
});

export const userIdentities = pgTable("user_identities", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  provider: text("provider").notNull(),
  subject: text("subject").notNull(),
  email: text("email"),
  lastLoginAt: ts("last_login_at").notNull().defaultNow(),
  ...common,
});

export const authSsoState = pgTable("auth_sso_state", {
  key: text("key").primaryKey(),
  provider: text("provider").notNull(),
  kind: text("kind").$type<"saml_request" | "saml_assertion">().notNull(),
  value: text("value").notNull().default(""),
  expiresAt: ts("expires_at").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const gatewayKeys = pgTable("gateway_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  hireId: uuid("hire_id").notNull(),
  runId: uuid("run_id"),
  createdBy: uuid("created_by"),
  label: text("label").notNull().default(""),
  prefix: text("prefix").notNull(),
  keyHash: text("key_hash").notNull(),
  status: text("status").$type<"active" | "revoked">().notNull().default("active"),
  expiresAt: ts("expires_at"),
  ipAllowlist: text("ip_allowlist").array().notNull().default([]),
  rateLimitPerMin: integer("rate_limit_per_min").notNull().default(60),
  lastUsedAt: ts("last_used_at"),
  requestCount: bigint("request_count", { mode: "number" }).notNull().default(0),
  inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
  outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
  rotatedFrom: uuid("rotated_from"),
  revokedAt: ts("revoked_at"),
  revokedBy: uuid("revoked_by"),
  ...common,
});

export const gatewayRequests = pgTable("gateway_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  keyId: uuid("key_id").notNull(),
  hireId: uuid("hire_id").notNull(),
  api: text("api").$type<"anthropic" | "openai">().notNull(),
  model: text("model").notNull(),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  latencyMs: integer("latency_ms").notNull().default(0),
  status: integer("status").notNull(),
  errorCode: text("error_code"),
  screened: text("screened"),
  at: ts("at").notNull().defaultNow(),
});

export type ArtifactKind = "report" | "market-map" | "comparison" | "simulation" | "learning-plan" | "lesson" | "quiz-result" | "digest" | "data";
export const runArtifacts = pgTable("run_artifacts", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  runId: uuid("run_id").notNull(),
  hireId: uuid("hire_id"),
  taskId: uuid("task_id"),
  kind: text("kind").$type<ArtifactKind>().notNull(),
  name: text("name").notNull(),
  version: integer("version").notNull().default(1),
  content: text("content").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** Per-org data keys wrapped by a KMS customer master key (KEY_PROVIDER=kms). */
export const orgDataKeys = pgTable("org_data_keys", {
  orgId: uuid("org_id").notNull(),
  version: integer("version").notNull(),
  kmsKeyId: text("kms_key_id").notNull(),
  wrappedKey: text("wrapped_key").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.orgId, t.version] })]);

// --- Desktop Link (migration 0014, docs/DESKTOP-LINK.md) ---------------------------------------------------------
type SealedJson = { ciphertext: string; iv: string; tag: string; keyId: string };
export const devices = pgTable("devices", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  ownerId: uuid("owner_id").notNull(),
  hireId: uuid("hire_id"),
  name: text("name").notNull().default(""),
  os: text("os").notNull().default(""),
  appVersion: text("app_version").notNull().default(""),
  tier: integer("tier").notNull().default(1),
  publicKey: text("public_key").notNull(),
  tokenHash: text("token_hash").notNull(),
  status: text("status").$type<"active" | "revoked">().notNull().default("active"),
  filesSync: boolean("files_sync").notNull().default(false),
  machineControl: boolean("machine_control").notNull().default(false),
  screenControl: boolean("screen_control").notNull().default(false),
  permsExpiresAt: ts("perms_expires_at"),
  grantVersion: integer("grant_version").notNull().default(1),
  killed: boolean("killed").notNull().default(false),
  lastSeenAt: ts("last_seen_at"),
  lastIp: text("last_ip"),
  revokedAt: ts("revoked_at"),
  revokedBy: uuid("revoked_by"),
  ...common,
});
export const devicePairings = pgTable("device_pairings", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  userId: uuid("user_id").notNull(),
  hireId: uuid("hire_id").notNull(),
  codeHash: text("code_hash").notNull(),
  status: text("status").$type<"pending" | "redeemed" | "expired" | "cancelled">().notNull().default("pending"),
  expiresAt: ts("expires_at").notNull(),
  attempts: integer("attempts").notNull().default(0),
  deviceId: uuid("device_id"),
  ...common,
});
export const deviceGrants = pgTable("device_grants", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  deviceId: uuid("device_id").notNull(),
  path: text("path").notNull(),
  canRead: boolean("can_read").notNull().default(true),
  canWrite: boolean("can_write").notNull().default(false),
  canDelete: boolean("can_delete").notNull().default(false),
  expiresAt: ts("expires_at"),
  createdBy: uuid("created_by"),
  revokedAt: ts("revoked_at"),
  ...common,
});
export const deviceSessions = pgTable("device_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  deviceId: uuid("device_id").notNull(),
  connectedAt: ts("connected_at").notNull().defaultNow(),
  disconnectedAt: ts("disconnected_at"),
  ip: text("ip"),
  appVersion: text("app_version").notNull().default(""),
  ...common,
});
export type PromptKind = "folder_access" | "delete" | "overwrite" | "command" | "screen" | "keyboard" | "egress";
export const devicePrompts = pgTable("device_prompts", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  deviceId: uuid("device_id").notNull(),
  runId: uuid("run_id"),
  hireId: uuid("hire_id"),
  kind: text("kind").$type<PromptKind>().notNull(),
  detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
  status: text("status").$type<"pending" | "approved" | "rejected" | "expired">().notNull().default("pending"),
  scope: text("scope").$type<"once" | "task" | "always">(),
  decidedBy: uuid("decided_by"),
  decidedVia: text("decided_via").$type<"web" | "device">(),
  decidedAt: ts("decided_at"),
  expiresAt: ts("expires_at").notNull(),
  ...common,
});
export const syncFiles = pgTable("sync_files", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  deviceId: uuid("device_id").notNull(),
  hireId: uuid("hire_id"),
  path: text("path").notNull(),
  size: bigint("size", { mode: "number" }).notNull(),
  sha256: text("sha256").notNull(),
  version: integer("version").notNull().default(1),
  sealed: jsonb("sealed").$type<SealedJson>().notNull(),
  workingSha256: text("working_sha256"),
  screened: jsonb("screened").$type<string[]>().notNull().default([]),
  expiresAt: ts("expires_at").notNull(),
  ...common,
});
export const syncJobs = pgTable("sync_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  deviceId: uuid("device_id").notNull(),
  kind: text("kind").$type<"upload" | "download" | "writeback">().notNull(),
  status: text("status").$type<"queued" | "running" | "done" | "failed" | "blocked">().notNull().default("queued"),
  path: text("path").notNull().default(""),
  bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
  error: text("error"),
  ...common,
});
export type ProposalStatus = "pending" | "approved" | "rejected" | "applied" | "conflict" | "kept_both" | "failed" | "expired";
export const writeBackProposals = pgTable("write_back_proposals", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  deviceId: uuid("device_id").notNull(),
  hireId: uuid("hire_id"),
  runId: uuid("run_id"),
  path: text("path").notNull(),
  kind: text("kind").$type<"new" | "change">().notNull(),
  baseSha256: text("base_sha256"),
  newSha256: text("new_sha256").notNull(),
  sealed: jsonb("sealed").$type<SealedJson>().notNull(),
  diff: text("diff").notNull().default(""),
  status: text("status").$type<ProposalStatus>().notNull().default("pending"),
  result: jsonb("result").$type<Record<string, unknown>>().notNull().default({}),
  decidedBy: uuid("decided_by"),
  decidedAt: ts("decided_at"),
  appliedAt: ts("applied_at"),
  expiresAt: ts("expires_at").notNull(),
  ...common,
});
export const notifications = pgTable("notifications", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  userId: uuid("user_id").notNull(),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
  link: text("link"),
  readAt: ts("read_at"),
  ...common,
});

// Desktop Link alerts and transfer quotas (migration 0016)
export type NotifyEvent = "prompt" | "proposal" | "run_finished" | "run_failed" | "run_needs_input" | "reconnect" | "device";
export const NOTIFY_EVENTS: NotifyEvent[] = ["prompt", "proposal", "run_finished", "run_failed", "run_needs_input", "reconnect", "device"];
export const notificationPrefs = pgTable("notification_prefs", {
  orgId: uuid("org_id").notNull(),
  userId: uuid("user_id").notNull(),
  event: text("event").$type<NotifyEvent>().notNull(),
  inApp: boolean("in_app").notNull().default(true),
  email: boolean("email").notNull().default(false),
  push: boolean("push").notNull().default(false),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.orgId, t.userId, t.event] })]);
export const pushSubscriptions = pgTable("push_subscriptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  userId: uuid("user_id").notNull(),
  endpoint: text("endpoint").notNull(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  userAgent: text("user_agent").notNull().default(""),
  failures: integer("failures").notNull().default(0),
  lastOkAt: ts("last_ok_at"),
  ...common,
});
export const deviceUsageDaily = pgTable("device_usage_daily", {
  orgId: uuid("org_id").notNull(),
  deviceId: uuid("device_id").notNull(),
  day: text("day").notNull(),
  upBytes: bigint("up_bytes", { mode: "number" }).notNull().default(0),
  downBytes: bigint("down_bytes", { mode: "number" }).notNull().default(0),
}, (t) => [primaryKey({ columns: [t.deviceId, t.day] })]);
