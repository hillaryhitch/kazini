/**
 * Typed client for the Kazini public API (ARCHITECTURE §6, §14.5, §15.3).
 * - Same-origin `/api/v1/...` (Next.js rewrites to API_URL), cookies sent.
 * - Mutations carry `x-kz-csrf` from the `kz_csrf` cookie (double-submit), falling back to the
 *   `csrfToken` returned by /v1/auth/me when the cookie is not readable.
 * - Lists come back as `{ items, nextCursor }`; errors as `{ error: { code, message, details? } }`.
 * - 401 redirects to /login?next=…
 * - Wire shapes are mapped to display-ready view-models in ./adapters (names, categories, live state).
 * - NEXT_PUBLIC_KZ_MOCK=1 routes every call to the in-browser mock; its responses pass through the
 *   same adapters unchanged.
 */
import type { CreateHireInput, DecideApprovalInput, DivisionStructure } from "@kazini/shared";
import * as A from "./adapters";
import type {
  AgentTemplate, Approval, AuditLog, AuthProviders, BillingSummary, CreateHireRequest, DiscoverResult, HireRequest, SsoConfig, Connector, CreateCredentialInput, CreateWorkflowInput, Credential,
  Dashboard, Division, DivisionDetail, DivisionTemplate, Hire, HireDetail, InvitationResult, Invoice, Me, Member, MemoryHealth,
  MemoryList, MemoryPolicyT, MemoryQuery, MemoryRecord, Org, PublishResult, Role, Run, RunDetail, RunEventRecord, RunStatus,
  AlertPrefsT, AlertPrefT, DeviceT, DeviceDetailT, DeviceGrantT, DesktopPolicyT, DevicePromptT, ProposalT, ProposalDetailT, ProposalStatusT, DeviceNotificationT, PairingT, PairedT,
  AdminGatewayKey, CustomDivisionInput, Connection, ImportedAgent, ImportTest, HireSetup, Artifact, ArtifactKindT, GatewayKeys, NewGatewayKey, Task, TrailEntry, TrailPage, TrailQuery, TrailVerify, UpdateHireInput, UpdateMemoryInput, UpdateWorkflowInput, Workflow, List,
  HarnessList,
} from "./types";

export const MOCK = process.env.NEXT_PUBLIC_KZ_MOCK === "1";
const gatewayEndpointsFallback = () => { const base = typeof window === "undefined" ? "https://kazini.example" : window.location.origin; return { anthropic: `${base}/gateway/anthropic`, openai: `${base}/gateway/openai/v1`, base }; };
const BASE = "/api";

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
    this.name = "ApiError";
  }
}

export function readCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const m = document.cookie.split("; ").find((c) => c.startsWith(name + "="));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
let csrfFallback: string | null = null;
export function setCsrfToken(t: string | null | undefined) { if (t) csrfFallback = t; }

function redirectToLogin() {
  if (typeof window === "undefined") return;
  const p = window.location.pathname;
  if (p.startsWith("/login") || p.startsWith("/invite")) return;
  const next = encodeURIComponent(p + window.location.search);
  window.location.assign(`/login?next=${next}`);
}

type Method = "GET" | "POST" | "PATCH" | "DELETE" | "PUT";
export interface RequestOptions { signal?: AbortSignal; noAuthRedirect?: boolean }
/** Fresh key per user action, so a network retry of the same click is not applied twice. */
export const idemKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

export async function request<T>(method: Method, path: string, body?: unknown, opts: RequestOptions = {}, extraHeaders: Record<string, string> = {}): Promise<T> {
  const url = `${BASE}${path}`;
  if (MOCK) {
    const { mockRequest, MockHttpError } = await import("./mock/server");
    try {
      return (await mockRequest(method, url, body)) as T;
    } catch (e) {
      if (e instanceof MockHttpError) {
        if (e.status === 401 && !opts.noAuthRedirect) redirectToLogin();
        throw new ApiError(e.status, e.code, e.message, e.details);
      }
      throw e;
    }
  }
  const headers: Record<string, string> = { accept: "application/json", ...extraHeaders };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET") {
    const csrf = readCookie("kz_csrf") ?? csrfFallback;
    if (csrf) headers["x-kz-csrf"] = csrf;
  }
  let res: Response;
  try {
    res = await fetch(url, { method, headers, credentials: "include", body: body === undefined ? undefined : JSON.stringify(body), signal: opts.signal, cache: "no-store" });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new ApiError(0, "network_error", "Can't reach Kazini. Check your connection and try again.");
  }
  if (res.status === 401 && !opts.noAuthRedirect) redirectToLogin();
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let json: unknown = null;
  if (text) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  if (!res.ok) {
    const err = (json as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    throw new ApiError(res.status, err?.code ?? `http_${res.status}`, friendly(err?.code, err?.message) ?? defaultMessage(res.status), err?.details);
  }
  return json as T;
}
function friendly(code?: string, message?: string) {
  if (code === "workflow_not_published") return "Publish this workflow before running it. Runs always use the latest published version.";
  if (code === "queue_unavailable") return "Kazini couldn't queue the work right now. Try again in a moment.";
  return message;
}
function defaultMessage(status: number) {
  if (status === 403) return "You don't have permission to do that.";
  if (status === 404) return "That item no longer exists.";
  if (status === 429) return "Too many requests. Wait a moment and try again.";
  if (status >= 500) return "Kazini hit a server error. Try again in a moment.";
  return "The request couldn't be completed.";
}

/** Lists may come back as `{items}` or a bare array. */
export function items<T>(x: List<T> | T[] | null | undefined): T[] {
  if (!x) return [];
  return Array.isArray(x) ? x : x.items ?? [];
}
export function qs(params: Record<string, string | number | boolean | undefined | null>) {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") s.set(k, String(v));
  const str = s.toString();
  return str ? `?${str}` : "";
}
/* eslint-disable @typescript-eslint/no-explicit-any */
type Raw = any;
const get = <T = Raw,>(p: string, o?: RequestOptions) => request<T>("GET", p, undefined, o);
const post = <T = Raw,>(p: string, b?: unknown) => request<T>("POST", p, b ?? {});
const patch = <T = Raw,>(p: string, b: unknown) => request<T>("PATCH", p, b);
const del = <T = Raw,>(p: string) => request<T>("DELETE", p);
const rawList = async (p: string) => A.listItems(await get(p));

// ---------------------------------------------------------------- lookup directory (names for ids)
type DirPart = "hires" | "divisions" | "workflows" | "members" | "templates" | "connectors" | "activeRuns" | "workflowRuns" | "me";
const DIR_TTL = 15_000;
const dirCache = new Map<DirPart, { at: number; p: Promise<unknown> }>();
function part<T>(k: DirPart, load: () => Promise<T>): Promise<T> {
  const hit = dirCache.get(k);
  if (hit && Date.now() - hit.at < DIR_TTL) return hit.p as Promise<T>;
  const p = load().catch((e) => { dirCache.delete(k); if (e instanceof ApiError && e.status === 403) return [] as unknown as T; throw e; });
  dirCache.set(k, { at: Date.now(), p });
  return p;
}
/** Drop cached lookups (after mutations or an org switch). */
export function invalidateDirectory(...parts: DirPart[]) {
  if (!parts.length) dirCache.clear();
  for (const p of parts) dirCache.delete(p);
}
const byId = (xs: Raw[], key = "id") => new Map<string, Raw>(xs.map((x) => [x[key], x]));
async function directory(...parts: DirPart[]): Promise<A.Directory> {
  const d = A.emptyDirectory();
  if (MOCK) return d;
  await Promise.all(parts.map(async (p) => {
    switch (p) {
      case "hires": d.hires = byId(await part(p, () => rawList("/v1/hires?limit=100"))); break;
      case "divisions": d.divisions = byId(await part(p, () => rawList("/v1/divisions?limit=100"))); break;
      case "workflows": d.workflows = byId(await part(p, () => rawList("/v1/workflows?limit=100"))); break;
      case "templates": d.templates = byId(await part(p, () => rawList("/v1/catalog/agents"))); break;
      case "connectors": d.connectors = byId(await part(p, () => rawList("/v1/connectors")), "key"); break;
      case "members": {
        const ms = await part(p, () => rawList("/v1/members"));
        d.members = new Map(ms.map((m: Raw) => [m.userId, { name: m.name || m.email, email: m.email }]));
        break;
      }
      case "activeRuns": {
        const rs = await part(p, async () => (await Promise.all(["running", "queued", "waiting_approval"].map((s) => rawList(`/v1/runs?status=${s}&limit=100`)))).flat());
        d.activeRuns = rs as Raw[];
        break;
      }
      case "workflowRuns": d.workflowRuns = await part(p, () => rawList("/v1/runs?kind=workflow&limit=100")); break;
      case "me": {
        const me = await part(p, () => get("/v1/auth/me", { noAuthRedirect: true })) as Raw;
        d.meId = me?.user?.id ?? null;
        const o = me?.currentOrg ?? me?.org;
        d.org = o ? { id: o.id, name: o.name } : null;
        break;
      }
    }
  }));
  return d;
}

// ---------------------------------------------------------------- endpoints
const adaptMe = (raw: Raw): Me => { const me = A.adaptMe(raw); setCsrfToken(me.csrfToken); return me; };

export const api = {
  auth: {
    login: async (email: string, password: string) => { invalidateDirectory(); return adaptMe(await request("POST", "/v1/auth/login", { email, password }, { noAuthRedirect: true })); },
    logout: async () => { invalidateDirectory(); return post<{ ok: true }>("/v1/auth/logout"); },
    me: async () => adaptMe(await get("/v1/auth/me")),
    switchOrg: async (orgId: string) => { invalidateDirectory(); return adaptMe(await post("/v1/auth/switch-org", { orgId })); },
    acceptInvitation: async (b: { token: string; name?: string; password?: string }) => { invalidateDirectory(); return adaptMe(await request("POST", "/v1/auth/accept-invitation", b, { noAuthRedirect: true })); },
    /** Public list of configured sign-in providers (drives the sign-in page buttons). */
    providers: () => request<AuthProviders>("GET", "/v1/auth/providers", undefined, { noAuthRedirect: true }),
    /** Home realm discovery: which provider (if any) owns this email's domain. */
    discover: (email: string) => request<DiscoverResult>("POST", "/v1/auth/discover", { email }, { noAuthRedirect: true }),
    /** Where the browser goes to start a redirect sign-in (OIDC, Entra ID, SAML). */
    ssoStartUrl: (providerId: string, next?: string, loginHint?: string) => `${BASE}/v1/auth/sso/${encodeURIComponent(providerId)}/start${qs({ next, login_hint: loginHint })}`,
    ldapLogin: async (providerId: string, username: string, password: string) => { invalidateDirectory(); return adaptMe(await request("POST", `/v1/auth/ldap/${encodeURIComponent(providerId)}/login`, { username, password }, { noAuthRedirect: true })); },
    /** Admin: configured providers, domain and group mappings (read-only). */
    ssoConfig: () => get<SsoConfig>("/v1/auth/sso/config"),
  },
  orgs: {
    list: async () => rawList("/v1/orgs"),
    current: async (): Promise<Org> => A.adaptOrg(await get("/v1/orgs/current")),
    update: async (b: Partial<Pick<Org, "name" | "markupPct" | "settings">>): Promise<Org> => A.adaptOrg(await patch("/v1/orgs/current", b)),
  },
  harnesses: {
    /** What an agent can run on, and the models the org calls "strong" (a recommendation only). */
    list: async (): Promise<HarnessList> => { const r = await get<Partial<HarnessList>>("/v1/harnesses"); return { items: r.items ?? [], strongModels: r.strongModels ?? [], strongModelsConfigured: Boolean(r.strongModelsConfigured) }; },
    setStrongModels: async (strongModels: string[]): Promise<Org> => A.adaptOrg(await patch("/v1/orgs/current", { settings: { harness: { strongModels } } })),
  },
  members: {
    list: async (): Promise<Member[]> => A.adaptMembers(await get("/v1/members")),
    invite: async (email: string, role: Role): Promise<InvitationResult> => {
      const r = await post("/v1/invitations", { email, role });
      invalidateDirectory("members");
      const inv = r.invitation ?? r;
      const token: string | null = r.token ?? null;
      return { email: inv.email, role: inv.role, expiresAt: inv.expiresAt ?? new Date(Date.now() + 7 * 864e5).toISOString(), token, acceptUrl: token && typeof window !== "undefined" ? `${window.location.origin}/invite/${token}` : null };
    },
    update: async (userId: string, role: Role) => { invalidateDirectory("members"); return patch<{ member: { userId: string; role: Role } }>(`/v1/members/${userId}`, { role }); },
    remove: async (userId: string) => { invalidateDirectory("members"); return del<{ ok: true }>(`/v1/members/${userId}`); },
  },
  catalog: {
    agents: async (q?: string, category?: string): Promise<AgentTemplate[]> => (await rawList(`/v1/catalog/agents${qs({ q, category })}`)).map(A.adaptTemplate),
    agent: async (id: string): Promise<AgentTemplate> => A.adaptTemplate(await get(`/v1/catalog/agents/${id}`)),
    divisions: async (): Promise<DivisionTemplate[]> => (await rawList("/v1/catalog/divisions")).map(A.adaptDivisionTemplate),
  },
  hires: {
    list: async (): Promise<Hire[]> => {
      const [raw, dir] = await Promise.all([rawList("/v1/hires?limit=100"), directory("templates", "activeRuns")]);
      return raw.map((h) => A.adaptHire(h, dir));
    },
    get: async (id: string): Promise<HireDetail> => {
      const [raw, dir] = await Promise.all([get(`/v1/hires/${id}`), directory("hires", "divisions", "workflows", "activeRuns")]);
      return A.adaptHireDetail(raw, dir);
    },
    /** IDE agents also return a first gateway key, shown once. */
    create: async (b: (typeof CreateHireInput)["_input"]): Promise<Hire & { gatewayKey?: NewGatewayKey }> => {
      const r = await post("/v1/hires", b); invalidateDirectory("hires");
      const hire = A.adaptHire(r, A.emptyDirectory());
      return r?.gatewayKey ? { ...hire, gatewayKey: { key: r.gatewayKey.key, gatewayKey: r.gatewayKey, endpoints: r.endpoints ?? gatewayEndpointsFallback() } } : hire;
    },
    update: async (id: string, b: UpdateHireInput): Promise<Hire> => { const r = await patch(`/v1/hires/${id}`, b); invalidateDirectory("hires"); return A.adaptHire(r, A.emptyDirectory()); },
    release: async (id: string): Promise<Hire> => { const r = await post(`/v1/hires/${id}/release`); invalidateDirectory("hires"); return A.adaptHire(r, A.emptyDirectory()); },
    /** Creates a task and queues an agent run. */
    assign: async (id: string, b: { title: string; description?: string; input?: Record<string, unknown> }): Promise<{ taskId: string; runId: string }> => {
      const r = await post(`/v1/hires/${id}/tasks`, b);
      invalidateDirectory("activeRuns");
      return { taskId: r.taskId ?? r.task?.id, runId: r.runId ?? r.run?.id };
    },
  },
  divisions: {
    list: async (): Promise<Division[]> => {
      const raw = await rawList("/v1/divisions?limit=100");
      if (MOCK) return raw.map((d) => A.adaptDivision(d));
      const tasks = await Promise.all(raw.map((d) => rawList(`/v1/tasks?divisionId=${d.id}&limit=100`).catch(() => [])));
      return raw.map((d, i) => A.adaptDivision(d, tasks[i]));
    },
    get: async (id: string): Promise<DivisionDetail> => {
      const [raw, dir] = await Promise.all([get(`/v1/divisions/${id}`), directory("hires", "divisions", "workflows", "templates", "activeRuns", "members")]);
      if (MOCK) return raw as DivisionDetail;
      const divRun = A.listItems(raw.runs).find((r: Raw) => r.kind === "division");
      const detail = divRun ? await get(`/v1/runs/${divRun.id}`).catch(() => null) : null;
      return A.adaptDivisionDetail(raw, dir, detail);
    },
    create: async (b: { templateId?: string; structure?: DivisionStructure; name: string; goal: string; budgetCapKes: number }): Promise<Division> => {
      const r = await post("/v1/divisions", b); invalidateDirectory("hires", "divisions"); return A.adaptDivision(r);
    },
    createCustom: async (b: CustomDivisionInput): Promise<Division> => {
      const r = await post("/v1/divisions/custom", b); invalidateDirectory("hires", "divisions"); return A.adaptDivision(r);
    },
    run: async (id: string, goal?: string): Promise<{ runId: string }> => { const r = await post(`/v1/divisions/${id}/run`, goal ? { goal } : {}); invalidateDirectory("activeRuns"); return { runId: r.runId }; },
    update: async (id: string, b: Partial<Pick<Division, "name" | "goal" | "budgetCapKes" | "status">>): Promise<Division> => A.adaptDivision(await patch(`/v1/divisions/${id}`, b)),
    disband: async (id: string): Promise<Division> => A.adaptDivision(await post(`/v1/divisions/${id}/disband`)),
  },
  tasks: {
    list: async (f: { divisionId?: string; hireId?: string; status?: string } = {}): Promise<Task[]> => (await rawList(`/v1/tasks${qs({ ...f, limit: 100 })}`)).map(A.adaptTask),
  },
  runs: {
    list: async (f: { kind?: string; status?: string; refId?: string } = {}): Promise<Run[]> => {
      const [raw, dir] = await Promise.all([rawList(`/v1/runs${qs({ ...f, limit: 100 })}`), directory("hires", "divisions", "workflows")]);
      return raw.map((r) => A.adaptRun(r, dir));
    },
    get: async (id: string): Promise<RunDetail> => {
      const [raw, dir] = await Promise.all([get(`/v1/runs/${id}`), directory("hires", "divisions", "workflows", "members")]);
      return A.adaptRunDetail(raw, dir);
    },
    cancel: async (id: string) => { invalidateDirectory("activeRuns"); return post<{ ok: true; cancelled: number }>(`/v1/runs/${id}/cancel`); },
  },
  approvals: {
    /** No status = every status (the api filters one status at a time, default pending). */
    list: async (status?: string): Promise<Approval[]> => {
      const statuses = status ? [status] : ["pending", "approved", "rejected", "expired"];
      const [lists, dir] = await Promise.all([
        MOCK ? Promise.all([rawList(`/v1/approvals${qs({ status })}`)]) : Promise.all(statuses.map((s) => rawList(`/v1/approvals?status=${s}&limit=100`))),
        directory("hires", "divisions", "workflows", "connectors", "members"),
      ]);
      return lists.flat().map((a) => A.adaptApproval(a, dir)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    decide: async (id: string, b: (typeof DecideApprovalInput)["_input"]): Promise<Approval> => {
      const r = await post(`/v1/approvals/${id}/decide`, b);
      invalidateDirectory("activeRuns");
      return A.adaptApproval(r, await directory("hires", "connectors", "members"));
    },
  },
  workflows: {
    list: async (): Promise<Workflow[]> => {
      const [raw, dir] = await Promise.all([rawList("/v1/workflows?limit=100"), directory("members", "workflowRuns")]);
      if (MOCK) return raw.map((w) => A.adaptWorkflow(w, dir));
      // The list omits graphs; fetch details (small N) so cards can show each workflow's shape.
      const details = await Promise.all(raw.slice(0, 40).map((w) => get(`/v1/workflows/${w.id}`).catch(() => null)));
      return raw.map((w, i) => A.adaptWorkflow(details[i] ?? w, dir));
    },
    get: async (id: string): Promise<Workflow> => A.adaptWorkflow(await get(`/v1/workflows/${id}`), await directory("members", "workflowRuns")),
    create: async (b: CreateWorkflowInput): Promise<Workflow> => { const r = await post("/v1/workflows", b); invalidateDirectory("workflows"); return A.adaptWorkflow(r, await directory("members")); },
    update: async (id: string, b: UpdateWorkflowInput): Promise<Workflow> => {
      await patch(`/v1/workflows/${id}`, b);
      invalidateDirectory("workflows");
      return api.workflows.get(id);
    },
    remove: async (id: string) => { invalidateDirectory("workflows"); return del<{ ok: true }>(`/v1/workflows/${id}`); },
    publish: async (id: string, opts: { rotateWebhookSecret?: boolean } = {}): Promise<PublishResult> => {
      const r = await post(`/v1/workflows/${id}/publish`, opts);
      invalidateDirectory("workflows");
      const workflow = await api.workflows.get(id);
      const hook = r?.webhook ?? null;
      return {
        workflow, version: Number(r?.version ?? workflow.publishedVersion ?? workflow.version),
        webhook: hook ? { url: typeof window !== "undefined" ? `${window.location.origin}/api${hook.path}` : `/api${hook.path}`, secretHeader: hook.secretHeader, ...(hook.secret ? { secret: hook.secret } : {}) } : null,
      };
    },
    /** Runs the latest PUBLISHED version. 409 `workflow_not_published` when nothing is published. */
    run: async (id: string, input: Record<string, unknown> = {}): Promise<{ runId: string }> => {
      const r = await post(`/v1/workflows/${id}/run`, { input });
      invalidateDirectory("activeRuns", "workflowRuns");
      return { runId: r.runId };
    },
    runs: async (id: string): Promise<Run[]> => {
      const [raw, dir] = await Promise.all([rawList(`/v1/workflows/${id}/runs?limit=100`), directory("workflows")]);
      return raw.map((r) => A.adaptRun(r, dir));
    },
  },
  connectors: {
    list: async (): Promise<Connector[]> => (await rawList("/v1/connectors")).map(A.adaptConnector).sort((a, b) => a.name.localeCompare(b.name)),
    get: async (key: string): Promise<Connector> => A.adaptConnector(await get(`/v1/connectors/${key}`)),
    generate: async (b: { name: string; openapiUrl?: string; openapiSpec?: string }): Promise<Connector> => { const r = await post("/v1/connectors/generate", b); invalidateDirectory("connectors"); return A.adaptConnector(r); },
  },
  credentials: {
    list: async (): Promise<Credential[]> => {
      const [raw, dir] = await Promise.all([rawList("/v1/credentials"), directory("members")]);
      return raw.map((c) => A.adaptCredential(c, dir));
    },
    create: async (b: CreateCredentialInput): Promise<Credential> => A.adaptCredential(await post("/v1/credentials", b), await directory("members")),
    remove: (id: string) => del<{ ok: true }>(`/v1/credentials/${id}`),
  },
  billing: {
    summary: async (from?: string, to?: string): Promise<BillingSummary> => A.adaptBilling(await get(`/v1/billing/summary${qs({ from, to })}`)),
    invoices: async (): Promise<Invoice[]> => (await rawList("/v1/billing/invoices")).map(A.adaptInvoice),
    /** (Re)generates the draft invoice for a calendar month, "YYYY-MM". */
    generateInvoice: async (month: string): Promise<Invoice> => A.adaptInvoice(await post("/v1/billing/invoices/generate", { month })),
  },
  audit: {
    list: async (f: { from?: string; to?: string; actor?: string; action?: string; cursor?: string } = {}): Promise<{ items: AuditLog[]; nextCursor: string | null }> => {
      const [raw, dir] = await Promise.all([get(`/v1/audit${qs({ ...f, limit: 100 })}`), directory("members", "hires")]);
      return { items: A.listItems(raw).map((x) => A.adaptAudit(x, dir)), nextCursor: raw?.nextCursor ?? null };
    },
  },
  dashboard: async (): Promise<Dashboard> => {
    const [raw, dir] = await Promise.all([get("/v1/dashboard"), directory("hires", "divisions", "workflows")]);
    // Spend series only for roles that see benefits (the api answers 403 to everyone else).
    const billing = MOCK || raw?.view === "usage" ? null : await get(`/v1/billing/summary`).then(A.adaptBilling).catch(() => null);
    return A.adaptDashboard(raw, dir, billing);
  },
  hireRequests: {
    list: async (f: { status?: string; mine?: boolean } = {}): Promise<HireRequest[]> => (await rawList(`/v1/hire-requests${qs({ status: f.status, mine: f.mine ? 1 : undefined })}`)).map(A.adaptHireRequest),
    create: async (b: CreateHireRequest): Promise<HireRequest> => A.adaptHireRequest(await request("POST", "/v1/hire-requests", b, {}, { "x-kz-idempotency-key": idemKey() })),
    approve: async (id: string, note?: string): Promise<{ request: HireRequest; hireId: string | null; divisionId: string | null }> => {
      const r = await request<Raw>("POST", `/v1/hire-requests/${id}/approve`, note ? { note } : {}, {}, { "x-kz-idempotency-key": idemKey() });
      invalidateDirectory("hires", "divisions");
      return { request: A.adaptHireRequest(r), hireId: r?.hire?.id ?? r?.request?.hireId ?? null, divisionId: r?.division?.id ?? r?.request?.divisionId ?? null };
    },
    decline: async (id: string, note: string): Promise<HireRequest> => A.adaptHireRequest(await post(`/v1/hire-requests/${id}/decline`, { note })),
    cancel: async (id: string): Promise<HireRequest> => A.adaptHireRequest(await post(`/v1/hire-requests/${id}/cancel`)),
  },
  imports: {
    list: async (): Promise<ImportedAgent[]> => (await get<{ items: ImportedAgent[] }>(`/v1/imports`)).items,
    create: async (b: { source: Record<string, unknown>; credential?: Record<string, string>; name?: string }): Promise<ImportedAgent> => (await post<{ import: ImportedAgent }>(`/v1/imports`, b)).import,
    manifest: async (b: { manifest: string; credential?: Record<string, string> }): Promise<ImportedAgent> => (await post<{ import: ImportedAgent }>(`/v1/imports/manifest`, b)).import,
    test: async (id: string): Promise<ImportTest> => (await post<{ test: ImportTest }>(`/v1/imports/${id}/test`, {})).test,
    update: async (id: string, b: Record<string, unknown>): Promise<ImportedAgent> => (await patch<{ import: ImportedAgent }>(`/v1/imports/${id}`, b)).import,
    publish: async (id: string): Promise<ImportedAgent> => (await post<{ import: ImportedAgent }>(`/v1/imports/${id}/publish`, {})).import,
    unpublish: async (id: string): Promise<ImportedAgent> => (await post<{ import: ImportedAgent }>(`/v1/imports/${id}/unpublish`, {})).import,
    remove: (id: string) => del<{ ok: true }>(`/v1/imports/${id}`),
  },
  connections: {
    list: async (): Promise<Connection[]> => (await get<{ items: Connection[] }>(`/v1/connections`)).items,
    create: async (b: { name: string; connector: string; type: string; data: Record<string, string>; shared?: boolean }): Promise<Credential> => { const r = await post<{ connection: Connection }>(`/v1/connections`, b); return { id: r.connection.id, name: r.connection.name, connector: r.connection.connector, type: r.connection.type, maskedHint: r.connection.maskedHint, createdAt: r.connection.createdAt, createdByName: "You", lastUsedAt: null }; },
    remove: (id: string) => del<{ ok: true }>(`/v1/connections/${id}`),
    setup: (hireId: string) => get<HireSetup>(`/v1/hires/${hireId}/setup`),
  },
  notifications: {
    prefs: async (): Promise<AlertPrefsT> => get<AlertPrefsT>(`/v1/notifications/prefs`),
    setPrefs: async (prefs: Array<Pick<AlertPrefT, "event" | "inApp" | "email" | "push">>): Promise<void> => { await request("PUT", `/v1/notifications/prefs`, { prefs }); },
    subscribePush: async (sub: { endpoint: string; keys: { p256dh: string; auth: string } }): Promise<void> => { await post(`/v1/notifications/push/subscribe`, sub); },
    unsubscribePush: async (endpoint: string): Promise<void> => { await post(`/v1/notifications/push/unsubscribe`, { endpoint }); },
    test: async (): Promise<void> => { await post(`/v1/notifications/test`, {}); },
  },
  devices: {
    list: async (): Promise<DeviceT[]> => (await get<{ devices: DeviceT[] }>(`/v1/devices`)).devices,
    admin: async (): Promise<{ policy: DesktopPolicyT; devices: DeviceT[] }> => get(`/v1/devices/admin`),
    get: async (id: string): Promise<DeviceDetailT> => get<DeviceDetailT>(`/v1/devices/${id}`),
    pairing: async (hireId: string): Promise<PairingT> => post<PairingT>(`/v1/devices/pairings`, { hireId }),
    pairingStatus: async (id: string): Promise<{ id: string; status: string; deviceId: string | null }> => get(`/v1/devices/pairings/${id}`),
    pair: async (b: { code: string; name: string; os: string; version: string; publicKey: string; tier: 0 | 1 }): Promise<PairedT> => post<PairedT>(`/v1/devices/pair`, b),
    update: async (id: string, b: { name?: string; filesSync?: boolean; machineControl?: boolean; screenControl?: boolean; permsExpiresAt?: string | null }): Promise<DeviceT> => (await patch<{ device: DeviceT }>(`/v1/devices/${id}`, b)).device,
    setGrants: async (id: string, grants: Array<Omit<DeviceGrantT, "id">>): Promise<void> => { await request("PUT", `/v1/devices/${id}/grants`, { grants }); },
    revoke: async (id: string): Promise<void> => { await post(`/v1/devices/${id}/revoke`); },
    kill: async (id: string, killed: boolean): Promise<DeviceT> => (await post<{ device: DeviceT }>(`/v1/devices/${id}/kill`, { killed })).device,
    prompts: async (): Promise<DevicePromptT[]> => (await get<{ prompts: DevicePromptT[] }>(`/v1/devices/prompts`)).prompts,
    decidePrompt: async (id: string, decision: "approved" | "rejected", scope: "once" | "task" | "always"): Promise<void> => { await post(`/v1/devices/prompts/${id}/decide`, { decision, scope }); },
    proposals: async (status?: ProposalStatusT): Promise<ProposalT[]> => (await get<{ proposals: ProposalT[] }>(`/v1/devices/proposals${status ? `?status=${status}` : ""}`)).proposals,
    proposal: async (id: string): Promise<ProposalDetailT> => get<ProposalDetailT>(`/v1/devices/proposals/${id}`),
    decideProposal: async (id: string, decision: "approved" | "rejected"): Promise<{ status: ProposalStatusT; queued: boolean }> => post(`/v1/devices/proposals/${id}/decide`, { decision }),
    notifications: async (): Promise<{ unread: number; notifications: DeviceNotificationT[] }> => get(`/v1/devices/notifications`),
    readNotifications: async (): Promise<void> => { await post(`/v1/devices/notifications/read`); },
    policy: async (): Promise<DesktopPolicyT> => (await get<{ policy: DesktopPolicyT }>(`/v1/devices/policy`)).policy,
    setPolicy: async (p: DesktopPolicyT): Promise<DesktopPolicyT> => (await request<{ policy: DesktopPolicyT }>("PUT", `/v1/devices/policy`, p)).policy,
  },
  gateway: {
    all: async (): Promise<AdminGatewayKey[]> => (await get<{ keys: AdminGatewayKey[] }>(`/v1/gateway/keys`)).keys,
    keys: async (hireId: string): Promise<GatewayKeys> => get<GatewayKeys>(`/v1/hires/${hireId}/gateway-keys`),
    create: async (hireId: string, b: { label?: string; ipAllowlist?: string[]; rateLimitPerMin?: number }): Promise<NewGatewayKey> => post<NewGatewayKey>(`/v1/hires/${hireId}/gateway-keys`, b),
    rotate: async (hireId: string, keyId: string, graceMinutes: number): Promise<NewGatewayKey> => post<NewGatewayKey>(`/v1/hires/${hireId}/gateway-keys/${keyId}/rotate`, { graceMinutes }),
    revoke: async (hireId: string, keyId: string): Promise<void> => { await post(`/v1/hires/${hireId}/gateway-keys/${keyId}/revoke`); },
    update: async (hireId: string, keyId: string, b: { label?: string; ipAllowlist?: string[]; rateLimitPerMin?: number }): Promise<void> => { await patch(`/v1/hires/${hireId}/gateway-keys/${keyId}`, b); },
  },
  artifacts: {
    forRun: async (runId: string): Promise<Artifact[]> => (await get<{ items: Artifact[] }>(`/v1/runs/${runId}/artifacts`)).items,
    forHire: async (hireId: string, kind?: ArtifactKindT): Promise<Artifact[]> => (await get<{ items: Artifact[] }>(`/v1/hires/${hireId}/artifacts${qs({ kind })}`)).items,
  },
  memory: {
    list: async (f: MemoryQuery & { limit?: number } = {}): Promise<MemoryList> => {
      const { trust, ...rest } = f;
      const [raw, dir] = await Promise.all([get(`/v1/memory${qs({ limit: 100, ...rest })}`), directory("hires", "divisions", "workflows", "members", "me")]);
      let items = A.listItems(raw).map((m) => A.adaptMemory(m, dir));
      if (trust) items = items.filter((m) => m.trust === trust); // trust is filtered client-side (not an api filter)
      return { items, nextCursor: raw?.nextCursor ?? null, total: raw?.total };
    },
    get: async (id: string): Promise<MemoryRecord> => A.adaptMemory(await get(`/v1/memory/${id}`), await directory("hires", "divisions", "workflows", "members", "me")),
    update: async (id: string, b: UpdateMemoryInput): Promise<MemoryRecord> => A.adaptMemory(await patch(`/v1/memory/${id}`, b), await directory("hires", "divisions", "workflows", "members", "me")),
    remove: (id: string) => del<{ ok: true; hardPurgeAfterDays?: number }>(`/v1/memory/${id}`),
    forgetNamespace: (namespace: string) => del<{ ok?: true; deleted: number; hardPurgeAfterDays?: number }>(`/v1/memory${qs({ namespace })}`),
    forgetUser: (userId: string) => post<{ ok?: true; deleted?: number; hardPurgeAfterDays?: number }>("/v1/memory/forget-user", { userId }),
    health: async (): Promise<MemoryHealth> => A.adaptMemoryHealth(await get("/v1/memory/health"), await directory("hires", "divisions", "workflows", "members", "me")),
    policy: async (): Promise<MemoryPolicyT> => A.adaptPolicy(await get("/v1/memory/policy")),
    updatePolicy: async (b: Partial<MemoryPolicyT>): Promise<MemoryPolicyT> => A.adaptPolicy(await patch("/v1/memory/policy", b)),
  },
  trail: {
    list: async (f: TrailQuery = {}): Promise<TrailPage> => {
      const raw = await get(`/v1/trail${qs({ limit: 100, ...f })}`);
      return { items: A.listItems(raw).map(A.adaptTrailEntry), nextCursor: raw?.nextCursor ?? null };
    },
    /** Reveal decrypts sealed content (audit.view); the reason is written to the audit log. */
    get: async (id: string, reveal?: { reason: string }): Promise<TrailEntry> =>
      A.adaptTrailEntry(await get(`/v1/trail/${id}${reveal ? qs({ reveal: 1, reason: reveal.reason }) : ""}`)),
    verify: () => get<TrailVerify>("/v1/trail/verify"),
    exportUrl: (format: "jsonl" | "csv", f: { from?: string; to?: string } = {}) => `${BASE}/v1/trail/export${qs({ format, ...f })}`,
  },
};

// ---------------------------------------------------------------- run streaming (SSE)
export type StreamMessage = { type: "event"; event: RunEventRecord } | { type: "status"; status: RunStatus } | { type: "end"; status: RunStatus; error?: string | null };
/**
 * Subscribe to `/api/v1/runs/:id/stream?after=<seq>`. The api sends:
 *  - `event: run_event` with `id: <seq>` and `data: <run event JSON>`
 *  - `event: status` with `data: {"status": "<RunStatus>"}` every poll
 *  - `event: end` with `data: {"status", "error"}` once the run is terminal, then closes.
 * EventSource reconnects with Last-Event-ID, so no events are lost.
 */
export function streamRun(runId: string, onMessage: (m: StreamMessage) => void, after = 0): () => void {
  if (MOCK) {
    let unsub: (() => void) | null = null;
    let cancelled = false;
    void import("./mock/server").then(({ mockSubscribe }) => { if (!cancelled) unsub = mockSubscribe(runId, onMessage); });
    return () => { cancelled = true; unsub?.(); };
  }
  if (typeof EventSource === "undefined") return () => {};
  const es = new EventSource(`${BASE}/v1/runs/${runId}/stream${qs({ after: after || undefined })}`, { withCredentials: true });
  let lastStatus: RunStatus | null = null;
  const onEvent = (e: MessageEvent) => { try { onMessage({ type: "event", event: A.normalizeEvent(JSON.parse(e.data)) }); } catch { /* ignore malformed */ } };
  es.addEventListener("run_event", onEvent as EventListener);
  es.onmessage = onEvent; // tolerate servers that send unnamed events
  es.addEventListener("status", (e) => {
    try {
      const { status } = JSON.parse((e as MessageEvent).data) as { status: RunStatus };
      if (status !== lastStatus) { lastStatus = status; onMessage({ type: "status", status }); }
    } catch { /* ignore */ }
  });
  es.addEventListener("end", (e) => {
    try {
      const d = JSON.parse((e as MessageEvent).data) as { status: RunStatus; error?: string | null };
      onMessage({ type: "end", status: d.status, error: d.error });
    } catch { /* ignore */ }
    es.close();
  });
  return () => es.close();
}
