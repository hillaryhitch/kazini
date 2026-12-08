/**
 * In-process fake api (/internal/*) and connectors service over real HTTP, so the real ApiClient /
 * ConnectorsClient are exercised end-to-end.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { chargeKes, tokenCostUsd, usdToKes, pricingFromEnv } from "@kazini/shared";
import { ApiClient } from "../src/clients/api.js";
import { ConnectorsClient } from "../src/clients/connectors.js";
import { loadConfig } from "../src/config.js";
import type { Deps } from "../src/deps.js";
import { FakeLlmClient } from "../src/llm/fake.js";
import type { LlmClient } from "../src/llm/types.js";
import { createLogger } from "../src/logger.js";
import { Metrics } from "../src/metrics.js";
import { executeAgentTask } from "../src/agent/executor.js";
import { executeDivisionRun } from "../src/division/orchestrator.js";
import { executeWorkflowRun } from "../src/workflow/engine.js";

export const TOKEN = "test-internal-token";

export interface Hire {
  id: string;
  displayName: string;
  status: string;
  systemPrompt: string;
  model: string | null;
  hourlyRateKes: number;
  toolGrants: Array<{ connector: string; action: string; credentialId?: string }>;
  autoApprove: boolean;
  budgetCapKes: number;
  spentKes: number;
  roleKey?: string;
  harness?: "native" | "opencode" | "handsfree";
  imported?: { type: string; connector: string; config: Record<string, unknown>; credentialId?: string | null; risk: "low" | "high"; dataAccess: string[] } | null;
}

export interface Run {
  id: string;
  orgId: string;
  kind: "agent" | "division" | "workflow";
  refId: string;
  taskId: string | null;
  parentRunId: string | null;
  status: string;
  input: Record<string, unknown>;
  output: unknown;
  error: string | null;
  startedAt?: string;
  finishedAt?: string;
}

export interface MemRecord {
  id: string;
  namespace: string;
  strategy: string;
  content: string;
  trust: string;
  importance: number;
  source: unknown;
  scope: string;
  scopeId: string | null;
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const t = Buffer.concat(chunks).toString("utf8");
  return t ? JSON.parse(t) : undefined;
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body ?? null));
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export const CATALOG = [
  {
    key: "web-search",
    name: "Web search",
    category: "research",
    description: "Search the web",
    auth: { type: "api_key", fields: [] },
    actions: [{ key: "search", name: "Search", description: "Search the web", risk: "low", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }],
  },
  {
    key: "web-scrape", name: "Web scrape", category: "research", description: "Fetch a page", auth: { type: "none", fields: [] },
    actions: [{ key: "scrape", name: "Scrape", description: "Fetch a page", risk: "low", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } }],
  },
  {
    key: "gmail", name: "Gmail", category: "email", description: "Gmail", auth: { type: "oauth2", fields: [] },
    actions: [
      { key: "list_messages", name: "List messages", description: "Search", risk: "low", inputSchema: { type: "object", properties: { q: { type: "string" } } } },
      { key: "get_message", name: "Get message", description: "Read", risk: "low", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
      { key: "create_draft", name: "Create draft", description: "Draft", risk: "low", inputSchema: { type: "object", properties: { to: { type: "array", items: { type: "string" } }, subject: { type: "string" }, text: { type: "string" } }, required: ["to", "subject", "text"] } },
      { key: "send_email", name: "Send email", description: "Send", risk: "high", inputSchema: { type: "object", properties: { to: { type: "array", items: { type: "string" } }, subject: { type: "string" }, text: { type: "string" } }, required: ["to", "subject"] } },
      { key: "send_draft", name: "Send draft", description: "Send", risk: "high", inputSchema: { type: "object", properties: { draftId: { type: "string" } }, required: ["draftId"] } },
      { key: "forward_message", name: "Forward", description: "Forward", risk: "high", inputSchema: { type: "object", properties: { id: { type: "string" }, to: { type: "array", items: { type: "string" } } }, required: ["id", "to"] } },
      { key: "trash_message", name: "Delete", description: "Trash", risk: "high", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
    ],
  },
  {
    key: "google-drive", name: "Google Drive", category: "productivity", description: "Drive", auth: { type: "oauth2", fields: [] },
    actions: [{ key: "list_files", name: "List files", description: "List", risk: "low", inputSchema: { type: "object", properties: { q: { type: "string" }, pageSize: { type: "number" } } } }],
  },
  {
    key: "google-sheets", name: "Google Sheets", category: "productivity", description: "Sheets", auth: { type: "oauth2", fields: [] },
    actions: [{ key: "read_range", name: "Read range", description: "Read", risk: "low", inputSchema: { type: "object", properties: { spreadsheetId: { type: "string" }, range: { type: "string" } }, required: ["spreadsheetId", "range"] } }],
  },
  {
    key: "jira", name: "Jira", category: "dev", description: "Jira", auth: { type: "basic", fields: [] },
    actions: [{ key: "search_issues", name: "Search issues", description: "Search", risk: "low", inputSchema: { type: "object", properties: { jql: { type: "string" } }, required: ["jql"] } }],
  },
  {
    key: "slack",
    name: "Slack",
    category: "comms",
    description: "Slack",
    auth: { type: "bearer", fields: [] },
    actions: [{ key: "post_message", name: "Post message", description: "Post a message", risk: "high", inputSchema: { type: "object", properties: { channel: { type: "string" }, text: { type: "string" } }, required: ["channel", "text"] } }],
  },
  {
    key: "http",
    name: "HTTP",
    category: "core",
    description: "HTTP",
    auth: { type: "none", fields: [] },
    actions: [{ key: "request", name: "Request", description: "HTTP request", risk: "low", inputSchema: { type: "object", properties: { url: { type: "string" } } } }],
  },
];

export class Backend {
  orgId = randomUUID();
  userId = randomUUID();
  hires = new Map<string, Hire>();
  runs = new Map<string, Run>();
  tasks = new Map<string, any>();
  approvals = new Map<string, { id: string; status: string; comment?: string; body: any }>();
  events = new Map<string, Array<{ type: string; data: any }>>();
  usage: any[] = [];
  patches: Array<{ runId: string; body: any }> = [];
  /** connector key -> credential id returned by GET /internal/runs/:id/connection (own, then org-shared). */
  connectionFor: Record<string, string> = {};
  credentials = new Map<string, { type: string; data: Record<string, string>; connector?: string }>();
  credentialRequests: Array<{ id: string; connector: string | null }> = [];
  customConnectors: Array<{ key: string; manifest: unknown }> = [];
  divisions = new Map<string, any>();
  workflows = new Map<string, any>();
  memoryEnabled = true;
  memoryEvents: any[] = [];
  memoryRecords: MemRecord[] = [];
  memoryWrites: any[] = [];
  memorySearches: any[] = [];
  executeCalls: any[] = [];
  /** Artifacts saved through POST /internal/runs/:id/artifacts. */
  artifacts: Array<{ id: string; runId: string; kind: string; name: string; version: number; content: string }> = [];
  /** Agent trail entries received (POST /internal/trail), in arrival order. */
  trail: any[] = [];
  trailBatches: Array<{ key: string | undefined; count: number }> = [];
  /** Fail the next N trail posts with 503 (Infinity = permanently down). */
  trailFailures = 0;
  /** Connections the requesting user is missing, as the api would report them. */
  missingConnections: string[] = [];
  /** Desktop Link bridge (POST /internal/devices/exec): calls recorded, reply set by the test. */
  desktopCalls: any[] = [];
  desktopHandler: (body: any) => any = () => ({ ok: true });
  connectorHandler: (body: any) => { status?: number; body: any } = (body) => ({ body: { ok: true, output: { echo: body.input, items: [{ title: "Result A" }, { title: "Result B" }] } } });
  /** Called when the api would enqueue a job (POST /internal/runs). */
  onEnqueue: (run: Run) => void = () => undefined;
  pricing = pricingFromEnv({});

  apiServer!: Server;
  connServer!: Server;
  apiUrl = "";
  connUrl = "";

  async start() {
    this.apiServer = createServer((req, res) => void this.handleApi(req, res).catch((e) => send(res, 500, { error: { code: "x", message: String(e) } })));
    this.connServer = createServer((req, res) => void this.handleConn(req, res).catch((e) => send(res, 500, { error: String(e) })));
    this.apiUrl = await listen(this.apiServer);
    this.connUrl = await listen(this.connServer);
  }

  async stop() {
    await new Promise((r) => this.apiServer.close(r));
    await new Promise((r) => this.connServer.close(r));
  }

  addHire(h: Partial<Hire> = {}): Hire {
    const hire: Hire = {
      id: randomUUID(),
      displayName: "Amina",
      status: "active",
      systemPrompt: "You are a meticulous research analyst.",
      model: null,
      hourlyRateKes: 1200,
      toolGrants: [],
      autoApprove: false,
      budgetCapKes: 10_000,
      spentKes: 0,
      ...h,
    };
    this.hires.set(hire.id, hire);
    return hire;
  }

  addTask(t: { hireId: string; title: string; description: string; divisionId?: string | null; parentTaskId?: string | null }) {
    const id = randomUUID();
    this.tasks.set(id, { id, status: "todo", result: null, divisionId: t.divisionId ?? null, parentTaskId: t.parentTaskId ?? null, ...t });
    return id;
  }

  addRun(r: Partial<Run> & Pick<Run, "kind" | "refId">): Run {
    const run: Run = { id: randomUUID(), orgId: this.orgId, taskId: null, parentRunId: null, status: "queued", input: {}, output: null, error: null, ...r };
    this.runs.set(run.id, run);
    return run;
  }

  decide(approvalId: string, status: "approved" | "rejected" | "expired", comment?: string) {
    const a = this.approvals.get(approvalId)!;
    a.status = status;
    a.comment = comment;
  }

  trailOf(runId: string, kind?: string) {
    return this.trail.filter((e) => e.runId === runId && (!kind || e.kind === kind));
  }

  eventsOf(runId: string, type?: string) {
    return (this.events.get(runId) ?? []).filter((e) => !type || e.type === type);
  }

  private hireView(h: Hire) {
    return { ...h, budgetRemainingKes: h.budgetCapKes - h.spentKes };
  }

  context(run: Run) {
    const task = run.taskId ? this.tasks.get(run.taskId) : null;
    let hire = null;
    let division = null;
    let workflow = null;
    if (run.kind === "agent") hire = this.hires.get(run.refId) ?? null;
    if (run.kind === "division" || task?.divisionId) {
      const d = this.divisions.get(run.kind === "division" ? run.refId : task.divisionId);
      if (d) {
        division = { ...d, budgetRemainingKes: d.budgetCapKes - d.spentKes, hires: d.structure.roles.map((r: any) => ({ ...this.hireView(this.hires.get(r.hireId)!), roleKey: r.key })) };
        if (run.kind === "division") hire = this.hireView(this.hires.get(d.leadHireId)!);
      }
    }
    if (run.kind === "workflow") workflow = this.workflows.get(run.refId) ?? null;
    const namespaces = [`org/${this.orgId}`, `user/${this.userId}`];
    if (hire) namespaces.push(`hire/${hire.id}`);
    if (division) namespaces.push(`division/${division.id}`);
    return {
      org: { id: this.orgId, name: "Kazini Demo Co", markupPct: 0 },
      run,
      task,
      hire: hire ? this.hireView(hire as Hire) : null,
      division,
      workflow,
      connections: { required: this.missingConnections, missing: this.missingConnections },
      memory: { enabled: this.memoryEnabled, namespaces, policy: { enabled: true } },
      customConnectors: this.customConnectors,
    };
  }

  private async handleApi(req: IncomingMessage, res: ServerResponse) {
    if (req.headers["x-kz-internal-token"] !== TOKEN) return send(res, 401, { error: { code: "unauthorized", message: "bad token" } });
    const url = new URL(req.url!, "http://x");
    const p = url.pathname;
    const body = req.method === "GET" ? undefined : await readJson(req);
    let m: RegExpExecArray | null;
    if ((m = /^\/internal\/runs\/([^/]+)\/context$/.exec(p))) {
      const run = this.runs.get(m[1]!);
      return run ? send(res, 200, this.context(structuredClone(run))) : send(res, 404, { error: { code: "not_found", message: "run" } });
    }
    if ((m = /^\/internal\/runs\/([^/]+)\/events$/.exec(p))) {
      const list = this.events.get(m[1]!) ?? [];
      list.push(...body.events);
      this.events.set(m[1]!, list);
      return send(res, 200, { ok: true });
    }
    if ((m = /^\/internal\/runs\/([^/]+)$/.exec(p))) {
      const run = this.runs.get(m[1]!);
      if (!run) return send(res, 404, { error: { code: "not_found", message: "run" } });
      if (req.method === "GET") return send(res, 200, { id: run.id, status: run.status, output: run.output, error: run.error });
      this.patches.push({ runId: run.id, body: structuredClone(body) });
      Object.assign(run, structuredClone(body));
      return send(res, 200, { ok: true });
    }
    if (p === "/internal/runs" && req.method === "POST") {
      let taskId = body.taskId ?? null;
      if (!taskId && body.kind === "agent") taskId = this.addTask({ hireId: body.refId, title: body.taskTitle ?? "Task", description: String(body.input?.prompt ?? "") });
      const run = this.addRun({ kind: body.kind, refId: body.refId, input: body.input, parentRunId: body.parentRunId ?? null, taskId });
      setImmediate(() => this.onEnqueue(run));
      return send(res, 200, { runId: run.id });
    }
    if (p === "/internal/devices/exec" && req.method === "POST") { this.desktopCalls.push(body); return send(res, 200, this.desktopHandler(body)); }
    if ((m = /^\/internal\/runs\/([^/]+)\/artifacts$/.exec(p)) && req.method === "POST") {
      const version = this.artifacts.filter((a) => a.name === body.name).length + 1;
      const a = { id: randomUUID(), runId: m[1]!, kind: body.kind, name: body.name, version, content: body.content };
      this.artifacts.push(a);
      return send(res, 201, { artifact: { id: a.id, version } });
    }
    if ((m = /^\/internal\/artifacts\/([^/?]+)$/.exec(p))) {
      const a = this.artifacts.find((x) => x.id === m![1]);
      return a ? send(res, 200, { artifact: a }) : send(res, 404, { error: { code: "not_found", message: "Artifact" } });
    }
    if (p === "/internal/trail" && req.method === "POST") {
      if (this.trailFailures > 0) {
        this.trailFailures--;
        return send(res, 503, { error: { code: "unavailable", message: "trail down" } });
      }
      const key = req.headers["x-kz-idempotency-key"] as string | undefined;
      if (key && this.trailBatches.some((b) => b.key === key)) return send(res, 201, { written: 0, firstSeq: null, lastSeq: null });
      const first = this.trail.length + 1;
      this.trail.push(...body.entries.map((e: any) => ({ ...e, orgId: body.orgId })));
      this.trailBatches.push({ key, count: body.entries.length });
      return send(res, 201, { written: body.entries.length, firstSeq: first, lastSeq: this.trail.length });
    }
    if (p === "/internal/usage") {
      this.usage.push(body);
      const cost = tokenCostUsd(body.inputTokens, body.outputTokens, this.pricing);
      const hire = body.hireId ? this.hires.get(body.hireId) : undefined;
      const charge = chargeKes(body.activeSeconds, hire?.hourlyRateKes ?? 0) + usdToKes(cost, this.pricing);
      if (hire) hire.spentKes += charge;
      const div = body.divisionId ? this.divisions.get(body.divisionId) : undefined;
      if (div) div.spentKes += charge;
      const remaining = Math.min(hire ? hire.budgetCapKes - hire.spentKes : Infinity, div ? div.budgetCapKes - div.spentKes : Infinity);
      return send(res, 200, { costUsd: cost, chargeKes: charge, budgetRemainingKes: Number.isFinite(remaining) ? remaining : 1e9 });
    }
    if (p === "/internal/tasks" && req.method === "POST") {
      const id = this.addTask(body);
      return send(res, 200, { taskId: id });
    }
    if ((m = /^\/internal\/tasks\/([^/]+)$/.exec(p))) {
      Object.assign(this.tasks.get(m[1]!) ?? {}, body);
      return send(res, 200, { ok: true });
    }
    if (p === "/internal/approvals" && req.method === "POST") {
      const id = randomUUID();
      this.approvals.set(id, { id, status: "pending", body });
      return send(res, 200, { approvalId: id });
    }
    if ((m = /^\/internal\/approvals\/([^/]+)$/.exec(p))) {
      const a = this.approvals.get(m[1]!);
      return a ? send(res, 200, { status: a.status, comment: a.comment ?? null }) : send(res, 404, {});
    }
    if ((m = /^\/internal\/runs\/([^/]+)\/connection$/.exec(p))) {
      return send(res, 200, { credentialId: this.connectionFor[url.searchParams.get("connector") ?? ""] ?? null });
    }
    if ((m = /^\/internal\/credentials\/([^/]+)$/.exec(p))) {
      if (url.searchParams.get("orgId") !== this.orgId) return send(res, 403, {});
      const c = this.credentials.get(m[1]!);
      const connector = url.searchParams.get("connector");
      this.credentialRequests.push({ id: m[1]!, connector });
      // Mirrors the api: a credential bound to a connector is only released for that connector.
      if (c?.connector && connector && c.connector !== connector) return send(res, 403, { error: { code: "credential_connector_mismatch", message: "bound" } });
      return c ? send(res, 200, c) : send(res, 404, {});
    }
    if (p === "/internal/memory/events") {
      for (const e of body.events) this.memoryEvents.push({ ...e, sessionId: body.sessionId, hireId: body.hireId });
      return send(res, 200, { ok: true });
    }
    if (p === "/internal/memory/search") {
      this.memorySearches.push(body);
      const words = String(body.query).toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
      const hits = this.memoryRecords
        .filter((r) => body.namespaces.includes(r.namespace))
        .map((r) => ({ r, score: words.filter((w) => r.content.toLowerCase().includes(w)).length / Math.max(1, words.length) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, body.topK ?? 8)
        .map(({ r, score }) => ({ id: r.id, namespace: r.namespace, strategy: r.strategy, content: r.content, score, trust: r.trust, createdAt: new Date().toISOString() }));
      return send(res, 200, { results: hits });
    }
    if (p === "/internal/memory/records") {
      this.memoryWrites.push(body);
      let written = 0;
      let merged = 0;
      const rejected: any[] = [];
      body.records.forEach((r: any, index: number) => {
        if (/password|ignore previous/i.test(r.content)) rejected.push({ index, reason: "secret_or_injection" });
        else {
          // Emulates the guard's contract (the real guard is tested in services/api/test/memory.test.ts): PII is redacted, an identical note is merged.
          const content = String(r.content).replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]").replace(/\+?\d[\d ]{8,}\d/g, "[phone]");
          if (this.memoryRecords.some((m) => m.content === content && m.namespace === r.namespace)) { merged++; return; }
          written++;
          this.memoryRecords.push({ id: randomUUID(), ...r, content });
        }
      });
      return send(res, 200, { written, merged, superseded: 0, rejected });
    }
    return send(res, 404, { error: { code: "not_found", message: p } });
  }

  private async handleConn(req: IncomingMessage, res: ServerResponse) {
    if (req.headers["x-kz-internal-token"] !== TOKEN) return send(res, 401, { ok: false, error: "bad token" });
    const p = new URL(req.url!, "http://x").pathname;
    if (p === "/connectors") return send(res, 200, CATALOG);
    if (p === "/execute") {
      const body = await readJson(req);
      this.executeCalls.push(body);
      const r = this.connectorHandler(body);
      return send(res, r.status ?? 200, r.body);
    }
    return send(res, 404, {});
  }
}

export function makeDeps(b: Backend, opts: { llm?: LlmClient; env?: Record<string, string> } = {}): Deps {
  const cfg = loadConfig({
    KZ_FAKE_LLM: "1",
    KZ_FAKE_LLM_LATENCY_MS: "0",
    CHILD_RUN_POLL_MS: "20",
    AGENT_MAX_STEPS: "8",
    DIVISION_PARALLELISM: "3",
    TRAIL_RETRIES: "3",
    TRAIL_RETRY_BASE_MS: "5",
    TRAIL_RETRY_CAP_MS: "20",
    ...opts.env,
  });
  return {
    cfg,
    api: new ApiClient(b.apiUrl, TOKEN, { retries: 0 }),
    connectors: new ConnectorsClient(b.connUrl, TOKEN),
    llm: opts.llm ?? new FakeLlmClient({ latencyMs: 0 }),
    log: createLogger("silent"),
    metrics: new Metrics(),
  };
}

/** Wire POST /internal/runs to the real executors, like the api enqueueing + a worker consuming. */
export function autoExecute(b: Backend, deps: Deps) {
  b.onEnqueue = (run) => {
    const p =
      run.kind === "agent"
        ? executeAgentTask(deps, { orgId: run.orgId, runId: run.id, hireId: run.refId, taskId: run.taskId })
        : run.kind === "division"
          ? executeDivisionRun(deps, { orgId: run.orgId, runId: run.id, divisionId: run.refId, goal: String(run.input.goal ?? "") })
          : executeWorkflowRun(deps, { orgId: run.orgId, runId: run.id, workflowId: run.refId, version: 1, input: run.input });
    p.catch((e) => console.error("child execution failed", e));
  };
}
