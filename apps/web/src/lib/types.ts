/**
 * Response DTOs for the public API (§6). Inputs come from @kazini/shared; these are the shapes
 * the web expects back. Mock fixtures implement exactly these types, so switching to the real
 * api is a matter of the api returning the same JSON.
 *
 * Conventions assumed:
 *  - camelCase JSON, ISO-8601 timestamps, money in KES as numbers, ids as uuid strings.
 *  - List endpoints return `{ items: T[] }` (a bare array is also accepted by the client).
 *  - Errors: `{ error: { code, message, details? } }` with a meaningful HTTP status.
 */
import type {
  AgentTemplate as SharedAgentTemplate,
  ConnectorManifest,
  NodeType,
  Permission,
  Role,
  RunStatus,
  ToolGrant,
  WorkflowGraph,
} from "@kazini/shared";
import type { AgentCategory, ApprovalStatus, HireStatus, RunEventType, RunKind, TaskStatus } from "@kazini/shared";

export type { Permission, Role, RunStatus, ToolGrant, WorkflowGraph, NodeType, ConnectorManifest };
export type AgentCategoryT = (typeof AgentCategory)["_output"];
export type HireStatusT = (typeof HireStatus)["_output"];
export type TaskStatusT = (typeof TaskStatus)["_output"];
export type ApprovalStatusT = (typeof ApprovalStatus)["_output"];
export type RunKindT = (typeof RunKind)["_output"];
export type RunEventTypeT = (typeof RunEventType)["_output"];

export interface List<T> { items: T[] }

// ---------------------------------------------------------------- identity
export type OrgKind = "internal" | "external";
export interface Org {
  id: string;
  name: string;
  slug: string;
  kind: OrgKind;
  markupPct: number;
  currency: "KES";
  settings: Record<string, unknown>;
  createdAt: string;
}
export interface User { id: string; email: string; name: string; platformAdmin: boolean }
export interface Membership { orgId: string; orgName: string; orgSlug: string; orgKind: OrgKind; role: Role }
export interface Me {
  user: User;
  memberships: Membership[];
  org: Org;
  role: Role;
  permissions: Permission[];
  csrfToken: string;
}
export interface Member {
  userId: string;
  email: string;
  name: string;
  role: Role;
  status: "active" | "invited" | "disabled";
  joinedAt: string;
  lastActiveAt: string | null;
  /** Pending invitations are listed with the members; `userId` is then `invitation:<id>`. */
  invitationId?: string;
  expiresAt?: string;
}
export interface InvitationResult { email: string; role: Role; expiresAt: string; token: string | null; acceptUrl: string | null }

// ---------------------------------------------------------------- catalog
export interface EvalDimension { key: string; label: string; score: number; benchmark?: number }
export interface TrackRecordItem { title: string; client: string; completedAt: string; hours: number; rating: number; outcome: string }
/** `evalReport` jsonb as the web reads it. All fields optional on the wire. */
export interface EvalReport {
  summary?: string;
  evaluatedAt?: string;
  cases?: number;
  passRate?: number;
  dimensions?: EvalDimension[];
  trackRecord?: TrackRecordItem[];
  stats?: { jobsCompleted: number; avgRating: number; hoursWorked: number; repeatHireRate: number };
  tokensPerHour?: { input: number; output: number };
  languages?: string[];
  /** Real catalogue fields (services/api seed). */
  suite?: string;
  method?: string;
  strengths?: string[];
  watchouts?: string[];
}
/** Where an agent's runs execute: the Kazini loop, or one of the sandboxed harnesses ("Handsfree" is the Freehand-based one). */
export type Harness = "native" | "opencode" | "handsfree";
export interface HarnessInfo { id: "opencode" | "handsfree"; label: string; default: boolean; enabled: boolean }
export interface HarnessList { items: HarnessInfo[]; strongModels: string[]; strongModelsConfigured: boolean }
export type AgentTemplate = Omit<SharedAgentTemplate, "evalReport" | "features" | "requiredConnections" | "harness"> & {
  harness?: Harness;
  features?: string[]; requiredConnections?: string[]; evalReport: EvalReport | null; createdAt?: string; hiresInOrg?: number;
  /** imported = runs on another platform and is treated as untrusted. */
  kind?: "native" | "imported"; risk?: "low" | "high"; dataAccess?: string[]; imported?: { type: ImportType; host: string | null; tested: boolean } | null;
};

export type ImportType = "a2a" | "mcp" | "openai" | "webhook" | "agentcore" | "copilot-studio" | "vertex" | "agentspace";
export interface ImportTest {
  at: string; ok: boolean; error?: string;
  described?: { protocol: string; name: string; description: string; skills: string[]; details: Record<string, unknown> };
}
export interface ImportedAgent {
  id: string; name: string; title: string; summary: string; skills: string[]; hourlyRateKes: number; category: AgentCategoryT;
  risk: "low" | "high"; dataAccess: string[]; published: boolean; kind: "imported"; evalScore: number | null; createdAt: string; hires: number;
  source: { type: ImportType; config: Record<string, unknown>; test: ImportTest | null; host: string | null } | null;
  credential: { id: string; name: string; hint: string | null } | null;
}

export interface DivisionRoleT {
  key: string;
  title: string;
  templateId: string;
  reportsTo: string | null;
  responsibilities: string;
  hireId?: string;
}
export interface DivisionTemplate {
  id: string;
  orgId: string | null;
  name: string;
  summary: string;
  structure: { roles: DivisionRoleT[] };
  defaultBudgetKes: number;
  /** Optional denormalised helpers; web computes them from templates if absent. */
  estimatedHourlyKes?: number;
}

// ---------------------------------------------------------------- hires
export interface HireTemplateSummary {
  id: string;
  name: string;
  title: string;
  avatar: string | null;
  category: AgentCategoryT;
  hourlyRateKes: number;
  evalScore: number | null;
  /** Capability flags from the template: "gateway" (IDE keys), "learner" (lesson mode), "mailbox". */
  features?: string[];
  /** Execution harness: "opencode" / "handsfree" agents run inside a sandboxed runner; default "native". */
  harness?: Harness;
  /** The model the template runs on (used to recommend Handsfree for strong models). */
  model?: string;
}
export interface Hire {
  id: string;
  /** The harness this agent runs on: its own choice, else its template's. */
  harness?: Harness;
  /** Set when someone chose a harness for this agent; null follows the template. */
  harnessOverride?: "opencode" | "handsfree" | null;
  orgId: string;
  templateId: string;
  template: HireTemplateSummary;
  hiredBy: string;
  displayName: string;
  status: HireStatusT;
  budgetCapKes: number;
  spentKes: number;
  activeSeconds: number;
  toolGrants: ToolGrant[];
  autoApprove: boolean;
  rating: number | null;
  notes: string | null;
  divisionId: string | null;
  /** Budget in agent-hours (everyone may see these; KES fields are owner/admin only and absent otherwise). */
  budgetHours: number;
  budgetHoursUsed: number;
  budgetHoursRemaining: number;
  budgetUsedPct: number;
  /** Live working state: derived from latest run. */
  activity: "idle" | "working" | "waiting_approval";
  currentTaskTitle: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface HireDetail extends Hire {
  stats: { tasksCompleted: number; tasksOpen: number; hoursThisMonth: number; spentThisMonthKes: number; avgRunMinutes: number };
  recentRuns: Run[];
  successRate?: number | null;
  runCount?: number;
  tokenCostUsd?: number;
}
export interface UpdateHireInput {
  /** null = back to the template's harness */
  harness?: "opencode" | "handsfree" | null;
  status?: "active" | "paused";
  budgetCapKes?: number;
  toolGrants?: ToolGrant[];
  autoApprove?: boolean;
  displayName?: string;
  notes?: string;
}

// ---------------------------------------------------------------- tasks / runs
export interface Task {
  id: string;
  divisionId: string | null;
  hireId: string | null;
  parentTaskId: string | null;
  title: string;
  description: string;
  status: TaskStatusT;
  result: { summary?: string; markdown?: string; [k: string]: unknown } | null;
  createdByUserId: string | null;
  createdByHireId: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface Run {
  id: string;
  kind: RunKindT;
  refId: string;
  /** Display name of the hire/division/workflow the run belongs to. */
  refName: string;
  taskId: string | null;
  taskTitle: string | null;
  parentRunId: string | null;
  status: RunStatus;
  input: Record<string, unknown>;
  output: unknown;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  activeSeconds: number;
  costUsd: number;
  chargeKes: number;
  inputTokens: number;
  outputTokens: number;
  createdAt: string;
  workflowVersion?: number | null;
}
export interface RunEventRecord {
  id: string;
  runId: string;
  seq: number;
  type: RunEventTypeT;
  data: Record<string, unknown>;
  at: string;
}
export interface RunUsageAgent { hireId: string | null; displayName: string; role: string | null; activeMinutes: number; calls: number; hourlyRateKes?: number | null; chargeKes?: number }
export interface RunUsage { byAgent: RunUsageAgent[]; totalActiveMinutes: number; totalChargeKes?: number }
export interface RunDetail extends Run { harness?: Harness; events: RunEventRecord[]; children?: Run[]; pendingApprovals?: Array<{ id: string; reason: string; desktop?: boolean }>; usage?: RunUsage }

// ---------------------------------------------------------------- divisions
export interface DivisionMember {
  roleKey: string;
  title: string;
  reportsTo: string | null;
  responsibilities: string;
  hire: Hire;
}
export interface Division {
  /** Percent of the budget used: shown to roles without benefits.view instead of KES. */
  budgetUsedPct: number;
  id: string;
  orgId: string;
  templateId: string | null;
  name: string;
  goal: string;
  status: "active" | "paused" | "completed" | "disbanded";
  budgetCapKes: number;
  spentKes: number;
  structure: { roles: DivisionRoleT[] };
  leadHireId: string | null;
  memberCount: number;
  progress: { done: number; total: number };
  createdAt: string;
  updatedAt: string;
}
export interface DivisionDetail extends Division {
  members: DivisionMember[];
  tasks: Task[];
  runs: Run[];
  /** Latest events across the division's runs, newest last. */
  activity: RunEventRecord[];
  /** Final report markdown from the lead (null until finished). */
  report: string | null;
  activeSeconds: number;
}

// ---------------------------------------------------------------- approvals
export interface Approval {
  id: string;
  runId: string;
  requestedByHireId: string | null;
  requestedBy: { hireId: string; displayName: string; title: string; templateId: string } | null;
  action: { connector: string; action: string; input: unknown };
  /** Denormalised from connector catalog for display. */
  connectorName: string;
  actionName: string;
  risk: "low" | "high";
  /** Optional current value of the target, for a diff preview. */
  before?: unknown;
  reason: string;
  status: ApprovalStatusT;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  comment: string | null;
  context: { kind: RunKindT; refName: string; taskTitle: string | null };
  createdAt: string;
}

// ---------------------------------------------------------------- workflows
export interface Workflow {
  id: string;
  name: string;
  description: string;
  status: "draft" | "active" | "archived";
  graph: WorkflowGraph;
  trigger: { type: "manual" | "schedule" | "webhook" | "email"; cron?: string; webhookUrl?: string } | null;
  version: number;
  publishedVersion: number | null;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  lastRun: { id: string; status: RunStatus; at: string } | null;
  runsThisMonth: number;
  nodeCount?: number;
  /** True when the saved draft differs from the published version (or nothing is published yet). */
  hasUnpublishedChanges?: boolean;
  versions?: Array<{ version: number; publishedBy: string; createdAt: string }>;
}
export interface PublishResult { workflow: Workflow; version: number; webhook: { url: string; secretHeader: string; secret?: string } | null }
export interface CreateWorkflowInput { name: string; description?: string; graph?: WorkflowGraph }
export interface UpdateWorkflowInput { name?: string; description?: string; graph?: WorkflowGraph; status?: Workflow["status"] }

// ---------------------------------------------------------------- connectors
export type ConnectorAuthTypeT = "none" | "api_key" | "bearer" | "basic" | "oauth2" | "custom";
/** `GET /v1/connectors` item (connectors service catalog, proxied by api). Sorted by key. */
export type Connector = Omit<ConnectorManifest, "auth"> & {
  /** simple-icons slug (https://cdn.simpleicons.org/<slug>) or an emoji, per iconType. */
  iconType?: "simple-icons" | "emoji";
  /** false for tenant custom (generated) connectors. */
  builtin?: boolean;
  auth: { type: ConnectorAuthTypeT; fields: Array<{ key: string; label: string; secret: boolean; optional?: boolean }>; accepts?: ConnectorAuthTypeT[]; optional?: boolean };
  /** Present on `POST /v1/connectors/generate` responses. */
  generator?: { warnings: string[]; truncated: boolean; totalOperations: number; actionCount: number; llmPolished: boolean };
};
export interface Credential {
  id: string;
  name: string;
  connector: string;
  type: "api_key" | "oauth2" | "basic" | "bearer" | "custom";
  maskedHint: string;
  createdAt: string;
  createdByName: string;
  lastUsedAt: string | null;
}
export interface CreateCredentialInput { name: string; connector: string; type: Credential["type"]; data: Record<string, string> }

// ---------------------------------------------------------------- billing
export interface SpendMember { hireId: string; displayName: string; hourlyRateKes: number; chargeKes: number; activeMinutes: number }
export interface SpendLine { id: string; name: string; chargeKes: number; costKes: number; hours: number; runs: number; humanEquivalentKes: number; activeMinutes?: number; members?: SpendMember[] }
export interface BillingSummary {
  from: string;
  to: string;
  currency: "KES";
  totals: {
    chargeKes: number;
    tokenCostKes: number;
    tokenCostUsd: number;
    activeHours: number;
    humanEquivalentKes: number;
    humanEquivalentHours: number;
    hoursSaved: number;
    inputTokens: number;
    outputTokens: number;
    runs: number;
    marginKes: number;
    savingsKes: number;
    llmCalls?: number;
  };
  assumptions?: { humanHourlyRateKes: number; humanEffortMultiplier: number; usdKesRate: number };
  byHire: SpendLine[];
  byDivision: SpendLine[];
  byWorkflow: SpendLine[];
  daily: Array<{ date: string; chargeKes: number; tokenCostKes: number; humanEquivalentKes: number }>;
}
export interface Invoice {
  id: string;
  number: string;
  periodStart: string;
  periodEnd: string;
  totalKes: number;
  status: "draft" | "issued" | "paid";
  lines: Array<{ description: string; quantity: number; unit: string; unitKes: number; amountKes: number }>;
  issuedAt: string | null;
  /** "November 2026" */
  label?: string;
}

// ---------------------------------------------------------------- audit & dashboard
export interface AuditLog {
  id: string;
  actorUserId: string | null;
  actorHireId: string | null;
  actorName: string;
  action: string;
  targetType: string;
  targetId: string | null;
  ip: string | null;
  data: Record<string, unknown>;
  at: string;
}
export interface ActivityItem {
  id: string;
  at: string;
  type: RunEventTypeT | "hire_created" | "division_started" | "workflow_published";
  actor: { kind: "hire" | "user" | "system"; id: string | null; name: string; templateId?: string };
  summary: string;
  ref: { kind: "hire" | "division" | "workflow" | "run" | "approval"; id: string; name: string } | null;
}
/** Non-admin home: the caller's own usage, no money. */
export interface UsageView {
  myRuns30d: number;
  myRunsInProgress: number;
  myAgentHours30d: number;
  myRunsByStatus: Partial<Record<RunStatus, number>>;
  myTasksByStatus: Partial<Record<TaskStatusT, number>>;
  myPendingRequests: number;
  myRecentRuns: Run[];
  hires: Array<{ id: string; displayName: string; status: HireStatusT; templateId: string; divisionId: string | null; activeHours: number; budgetHours: number; budgetHoursUsed: number; budgetHoursRemaining: number; budgetUsedPct: number }>;
}
export interface Dashboard {
  /** "benefits" for owner/admin (savings, spend), "usage" for everyone else. */
  view: "benefits" | "usage";
  usage: UsageView;
  activeHires: number;
  divisionsWorking: number;
  hoursThisMonth: number;
  /** null when the api only reports a rolling 30-day window. */
  hoursLastMonth: number | null;
  spendKesThisMonth: number;
  humanEquivalentKes: number;
  hoursSaved: number;
  pendingApprovals: number;
  runsToday: number;
  spendSeries: Array<{ date: string; chargeKes: number; humanEquivalentKes: number }>;
  activity: ActivityItem[];
  topHires: Array<{ hireId: string; displayName: string; templateId: string; title: string; hours: number; chargeKes: number }>;
  spend30dKes?: number;
  savings30dKes?: number;
  successRate30d?: number | null;
  runsInProgress?: number;
  activeMemories?: number;
}

// ---------------------------------------------------------------- hire requests (§17)
export type HireRequestStatusT = "pending" | "approved" | "declined" | "cancelled";
export interface HireRequest {
  id: string;
  kind: "agent" | "division";
  templateId: string | null;
  divisionTemplateId: string | null;
  template: { id: string; name: string; title: string; category: AgentCategoryT } | null;
  divisionTemplate: { id: string; name: string; roles: number } | null;
  reason: string;
  hoursPerMonth: number;
  neededBy: string | null;
  status: HireRequestStatusT;
  requestedBy: { id: string; name: string; email: string } | null;
  decidedBy: { id: string; name: string; email: string } | null;
  decidedAt: string | null;
  decisionNote: string | null;
  hireId: string | null;
  divisionId: string | null;
  createdAt: string;
}
export interface CreateHireRequest { templateId?: string; divisionTemplateId?: string; reason: string; hoursPerMonth: number; neededBy?: string }

// ---------------------------------------------------------------- sign-in (§16)
export type AuthProviderType = "oidc" | "entra" | "saml" | "ldap";
export interface AuthProvider { id: string; type: AuthProviderType; label: string; kind: "redirect" | "password"; startUrl?: string }
export interface AuthProviders { providers: AuthProvider[]; password: { enabled: boolean } }
export interface DiscoverResult { domain: string | null; provider: AuthProvider | null; password: boolean; ssoOnly: boolean }
export interface SsoProviderConfig extends AuthProvider {
  domains: string[];
  org: string | null;
  appliesToThisOrg: boolean;
  jit: boolean;
  defaultRole: Role;
  syncRoles: boolean;
  roleMapping: Record<string, Role>;
  testUrl: string;
  details: Record<string, unknown>;
}
export interface SsoConfig { callbackBase: string; localLoginEnabled: boolean; ssoOnly: boolean; orgDomains: string[]; providers: SsoProviderConfig[] }

// ---------------------------------------------------------------- memory (§14)
export type MemoryScopeT = "org" | "division" | "hire" | "user" | "workflow";
export type MemoryStrategyT = "semantic" | "preference" | "summary" | "episodic";
export type MemoryTrustT = "verified" | "unverified";
export type MemoryStatusT = "active" | "superseded" | "deleted";
export interface MemoryRecord {
  id: string;
  namespace: string;
  scope: MemoryScopeT;
  scopeId: string | null;
  /** Display name of the scope owner (agent, division, workflow, person, org). */
  scopeName: string;
  strategy: MemoryStrategyT;
  content: string;
  importance: number;
  confidence: number;
  trust: MemoryTrustT;
  source: { runId?: string; eventSeq?: number; kind: "extracted" | "explicit" | "human"; runName?: string };
  status: MemoryStatusT;
  supersededBy: string | null;
  expiresAt: string | null;
  lastAccessedAt: string | null;
  accessCount: number;
  /** Counts only, never the redacted values. */
  redactions: Record<string, number> | null;
  createdAt: string;
  updatedAt: string;
  /** Search hit relevance (only on `q` searches, which return lean records). */
  score?: number;
  partial?: boolean;
  /** Edited by a person (verified). */
  edited?: boolean;
  mergedCount?: number;
}
export interface MemoryList { items: MemoryRecord[]; nextCursor: string | null; total?: number }
export interface MemoryQuery {
  namespace?: string; scope?: MemoryScopeT; scopeId?: string; strategy?: MemoryStrategyT;
  q?: string; status?: MemoryStatusT; trust?: MemoryTrustT; cursor?: string;
}
export interface MemoryHealth {
  policy: MemoryPolicyT;
  totals: { active: number; superseded: number; deleted: number; stale: number; expiringSoon: number; nearDuplicates: number };
  byNamespace: Array<{ namespace: string; scope: MemoryScopeT; name: string; count: number }>;
  byStrategy: Record<MemoryStrategyT, number>;
  byTrust: Record<MemoryTrustT, number>;
  /** Redaction counts by kind (email, phone, card_number, …). Never the values. */
  redactions: Record<string, number>;
  shortTerm: { events: number; sessions: number; tokens: number };
  lastPurgeAt: string | null;
  generatedAt: string;
}
export interface MemoryPolicyT { enabled: boolean; shortTermTtlDays: number; longTermTtlDays: number | null; allowPersonalData: boolean }
export interface UpdateMemoryInput { content?: string; importance?: number; status?: MemoryStatusT }

// ---------------------------------------------------------------- agent trail (§15)
export type TrailActorT = "agent" | "human" | "system";
export interface TrailEntry {
  id: string;
  seq: number;
  runId: string | null;
  /** Top-level run (a division or workflow run for delegated child runs). */
  rootRunId?: string | null;
  divisionId?: string | null;
  workflowId?: string | null;
  hireId: string | null;
  kind: import("@kazini/shared").TrailKind;
  actor: TrailActorT;
  summary: string;
  data: Record<string, unknown>;
  createdAt: string;
  hasSensitive: boolean;
  /** Only present on `GET /v1/trail/:id?reveal=1` (audit.view). */
  sensitive?: Record<string, unknown> | null;
}
export interface TrailQuery {
  runId?: string; hireId?: string; divisionId?: string; workflowId?: string; kind?: string; actor?: TrailActorT | "";
  from?: string; to?: string; q?: string; limit?: number; cursor?: string;
}
export interface TrailPage { items: TrailEntry[]; nextCursor: string | null }
export interface TrailVerify { ok: boolean; checked: number; firstBrokenSeq: number | null }

// ---------------------------------------------------------------- IDE gateway and artifacts
export interface GatewayKey {
  id: string; hireId: string; label: string; prefix: string; status: "active" | "revoked"; active: boolean;
  expiresAt: string | null; ipAllowlist: string[]; rateLimitPerMin: number; lastUsedAt: string | null;
  requestCount: number; inputTokens: number; outputTokens: number; createdAt: string; createdByName: string | null; rotatedFrom: string | null;
}
export interface AdminGatewayKey extends GatewayKey { hireName: string }
export interface GatewayUsageDay { day: string; requests: number; inputTokens: number; outputTokens: number; errors: number }
export interface GatewayEndpoints { anthropic: string; openai: string; base: string }
export interface GatewayKeys { keys: GatewayKey[]; usage: GatewayUsageDay[]; endpoints: GatewayEndpoints }
/** Returned once, at creation or rotation. The plaintext key is never available again. */
export interface NewGatewayKey { key: string; gatewayKey: GatewayKey; endpoints: GatewayEndpoints }

export type ArtifactKindT = "report" | "market-map" | "comparison" | "simulation" | "learning-plan" | "lesson" | "quiz-result" | "digest" | "data";
export interface Artifact { id: string; runId: string; hireId: string | null; kind: ArtifactKindT; name: string; version: number; createdAt: string; content: string }
export interface MapCell { value: string; source: string; retrieved: string }
export interface MarketMap {
  market: string; asOf: string;
  axes: { x: { label: string; low: string; high: string }; y: { label: string; low: string; high: string } };
  companies: Array<{ name: string; url: string; x: number; y: number; segment: "direct" | "adjacent" | "emerging"; positioning: MapCell; products: MapCell[]; pricing: MapCell; funding: MapCell; news: MapCell[] }>;
  features: string[];
  comparison: Array<{ company: string; cells: Array<{ feature: string; value: "yes" | "partial" | "no" | "unknown"; source: string; retrieved: string }> }>;
}
export interface SimulationModel {
  question: string; asOf: string; seed: number; note?: string;
  assumptions: Array<{ name: string; kind: "data" | "assumption"; base: number; low: number; high: number; source: string }>;
  code: string; inputs: Record<string, unknown>;
  results: { worstP10?: number; baseP50?: number; bestP90?: number; probBelowCurrentRevenue?: number; sensitivity?: Array<{ input: string; swing: number }> } & Record<string, unknown>;
}
export interface LearningPlan {
  skill: string; goal: string; level: string; hoursPerWeek: number; updatedAt?: string;
  modules: Array<{ id: string; title: string; outcome: string; status: "todo" | "learning" | "done"; mastery: number }>;
  reviewQueue: Array<{ topic: string; dueAt: string }>;
}
export interface QuizQuestion { id: string; prompt: string; choices: string[]; answerIndex: number; explanation?: string }
export interface LessonTurn {
  type: "diagnostic" | "lesson" | "quiz" | "feedback" | "review"; module?: string; title: string; body?: string; example?: string;
  questions?: QuizQuestion[]; confidence?: "high" | "medium" | "low"; uncertainty?: string | null; sources?: Array<{ title: string; url: string }>;
  feedback?: { correct: number; total: number; misconceptions: string[]; reteach: string }; nextReview?: Array<{ topic: string; dueAt: string }>;
}

// ---------------------------------------------------------------- connections
export interface Connection {
  id: string; name: string; connector: string; type: "api_key" | "oauth2" | "basic" | "bearer" | "custom"; maskedHint: string;
  scope: "org" | "user"; ownerName: string | null; mine: boolean; removable: boolean; createdAt: string;
}
export interface SetupItem { requirement: string; alternatives: string[]; satisfied: boolean; via: "org" | "own" | null; connector: string | null }
export interface HireSetup { needsSetup: boolean; items: SetupItem[] }

/** One member of a hand-built division: an existing hire, or a new hire from a template (hours budget, default 20). */
export type CustomMember = { hireId: string; responsibilities?: string } | { templateId: string; displayName?: string; hours?: number; responsibilities?: string };
export interface CustomDivisionInput { name: string; goal: string; lead: CustomMember; specialists: CustomMember[] }

// --- Desktop Link (docs/DESKTOP-LINK.md) ---
export interface DeviceT {
  id: string; hireId: string | null; ownerId: string; name: string; os: string; appVersion: string; tier: 0 | 1; status: "active" | "revoked"; online: boolean;
  filesSync: boolean; machineControl: boolean; screenControl: boolean; permsExpiresAt: string | null; permsActive: boolean; killed: boolean;
  grantVersion: number; lastSeenAt: string | null; createdAt: string; revokedAt: string | null; capabilities: { extension: boolean; nativeDialog: boolean } | null;
  ownerEmail?: string; ownerName?: string;
}
export interface DeviceGrantT { id?: string; path: string; read: boolean; write: boolean; delete: boolean; expiresAt: string | null }
export interface DesktopPolicyT {
  filesSyncEnabled: boolean; machineControlEnabled: boolean; screenControlEnabled: boolean; allowedFolders: string[]; requireApprovalForWrites: boolean;
  retentionDays: number; maxFileMb: number; maxDeviceMb?: number; maxFilesPerDevice?: number;
  /** Sync transfer limits; 0 means the server default. */
  deviceUploadKbps?: number; deviceDownloadKbps?: number; orgUploadKbps?: number; orgDownloadKbps?: number;
  deviceDailyUploadMb?: number; deviceDailyDownloadMb?: number; orgDailyUploadMb?: number; orgDailyDownloadMb?: number;
}
export interface DeviceDetailT {
  device: DeviceT; policy: DesktopPolicyT; grants: DeviceGrantT[];
  sessions: Array<{ id: string; connectedAt: string; disconnectedAt: string | null; ip: string | null; appVersion: string }>;
  activity: Array<{ id: string; kind: string; status: string; path: string; bytes: number; at: string }>;
  files: Array<{ path: string; size: number; version: number; expiresAt: string }>;
}
export interface DevicePromptT { id: string; deviceId: string; deviceName: string; kind: "folder_access" | "delete" | "overwrite" | "command" | "screen" | "keyboard" | "egress"; summary: string; detail: { path?: string; folder?: string; command?: string }; runId: string | null; expiresAt: string; createdAt: string }
export type ProposalStatusT = "pending" | "approved" | "rejected" | "applied" | "conflict" | "kept_both" | "failed" | "expired";
export interface ProposalT { id: string; deviceId: string; deviceName?: string; path: string; kind: "new" | "change"; status: ProposalStatusT; result: Record<string, unknown>; createdAt: string; decidedAt: string | null; appliedAt: string | null; expiresAt: string }
export interface ProposalDetailT extends ProposalT { diff: string; preview: string | null; size: number }
export interface DeviceNotificationT { id: string; kind: string; title: string; body: string; link: string | null; read: boolean; createdAt: string }
export interface PairingT { pairingId: string; code: string; expiresAt: string; link: string; deepLink: string; server: string }
export interface PairedT { deviceId: string; deviceToken: string; serverPublicKey: string; wsUrl: string; apiBase: string }

// ---------------------------------------------------------------- alert preferences (Desktop Link)
export type AlertEventT = "prompt" | "proposal" | "run_finished" | "run_failed" | "run_needs_input" | "reconnect" | "device";
export interface AlertPrefT { event: AlertEventT; label: string; inApp: boolean; email: boolean; push: boolean; custom?: boolean }
export interface AlertPrefsT { prefs: AlertPrefT[]; emailAvailable: boolean; pushAvailable: boolean; vapidPublicKey: string | null; pushSubscriptions: number }
