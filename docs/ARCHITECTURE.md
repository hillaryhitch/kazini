# Kazini — Architecture & Service Contract

Kazini ("at work" in Swahili) is an enterprise platform where people **hire AI talent the way they hire people**:

1. **Hire an agent**: a single AI worker with a skill set, an evidence-based CV and an hourly rate.
2. **Hire a division**: a structured team of agents (lead + specialists) given a goal and a budget.
3. **Build a workflow**: an n8n-style visual workflow whose steps are connectors, logic, code, human approvals, and hired agents/divisions.

It is **multi-tenant from day one** (the operator's own company is tenant #1; external client companies are further tenants), model-neutral, and routes **all LLM traffic through LiteLLM** (default model: Claude Sonnet 5.5).

> This document is the contract between services. Every service MUST follow it. If something here is ambiguous, choose the most secure, simplest reading and document the choice in that service's README.

---

## 1. Repository layout (pnpm monorepo, TypeScript everywhere, Node 22)

```
kazini/
  apps/web/            Next.js 15 (App Router) front end           :3000
  services/api/        Fastify API + Postgres (system of record)   :4000
  services/runtime/    Worker: agents, divisions, workflow engine  :4100 (health/metrics only)
  services/connectors/ Connector service: catalog, execute, MCP    :4200
  packages/shared/     Zod schemas, types, job payloads, pricing   (imported as "@kazini/shared")
  infra/               docker-compose, LiteLLM config, Dockerfiles
  docs/
```

Tooling: pnpm workspaces, TypeScript strict, ESM, `tsx` for dev, `vitest` for tests, `eslint` optional. Each service has scripts: `dev`, `build`, `start`, `test`, `typecheck`.

## 2. Services and responsibilities

| Service | Owns | Talks to |
|---|---|---|
| **api** | The ONLY service with database access. Identity, organisations (tenants), RBAC, sessions, catalog, hires, divisions, tasks, workflows, runs, approvals, credentials vault, usage metering, billing, audit log. Public REST under `/v1`, internal REST under `/internal`. Enqueues jobs. | Postgres, Redis (BullMQ producer), connectors (catalog proxy) |
| **runtime** | Stateless workers consuming BullMQ queues. Runs agent tasks (LLM tool loop via LiteLLM), division orchestration (lead decomposes goal, delegates to members, reviews), and the workflow engine (DAG execution, retries, waits for approvals). Reports everything back to api `/internal`. | Redis (BullMQ consumer), LiteLLM, connectors, api `/internal` |
| **connectors** | Connector framework + registry. Executes connector actions with credentials passed per call, never stores secrets. Generic HTTP connector, MCP client, built-in connectors, connector generator (OpenAPI -> connector manifest via LLM). | External APIs, LiteLLM (generator only) |
| **web** | All UI. Talks only to api via same-origin `/api/*` rewrite to `API_URL` (Next.js rewrites). Never to runtime/connectors directly. | api |

## 3. Security model (non-negotiable)

- **Tenancy**: every tenant-owned table has `org_id uuid not null`. api sets `SET LOCAL app.org_id = '<uuid>'` per request transaction and Postgres **Row Level Security** policies restrict rows to `org_id = current_setting('app.org_id')::uuid`. App code ALSO filters by org_id (defence in depth). The DB role used by the app is NOT a superuser and does NOT bypass RLS (use `FORCE ROW LEVEL SECURITY`).
- **AuthN**: email + password (argon2id) and enterprise sign-in (§16): any number of OIDC / Microsoft Entra ID, SAML 2.0 (ADFS) and LDAPS (Active Directory) providers from `SSO_PROVIDERS` (legacy `OIDC_*` still works as one provider), with group → role mapping, JIT provisioning, home realm discovery and per-org SSO-only enforcement. Sessions: opaque random 32-byte token in an `HttpOnly; Secure; SameSite=Lax` cookie `kz_session`; only the SHA-256 hash stored in DB; 12h idle / 7d absolute expiry; rotate on login. Optional TOTP MFA field reserved.
- **CSRF**: state-changing requests require header `x-kz-csrf` equal to the `kz_csrf` cookie (double-submit) in addition to SameSite.
- **AuthZ (RBAC)** roles per org membership: `owner > admin > manager > member > viewer`. Permission map lives in `@kazini/shared` (`PERMISSIONS`). Checked server-side on every route. Hiring (`hires.create`, `divisions.create`) is owner/admin only; everyone else except viewers asks with a hire request (§17). Benefit and financial-value data is owner/admin only (`benefits.view`, `billing.view`) and is stripped from every response server-side for other roles (§17.1).
- **Platform roles**: `platform_admin` flag on users (operator staff) may create tenants; cannot read tenant data without an explicit audited support grant (out of scope v1: just no access).
- **Secrets**: credentials (API keys, OAuth tokens for connectors) encrypted with AES-256-GCM using `KZ_ENCRYPTION_KEY` (32 bytes base64) or, with `KEY_PROVIDER=kms`, per-org data keys wrapped by an AWS KMS key (§32). Never returned by public API after creation (only masked). Decrypted only for `/internal` calls from runtime.
- **Service-to-service**: `/internal/*` requires header `x-kz-internal-token` == `KZ_INTERNAL_TOKEN` (constant-time compare) and is bound to a private interface in production. Connectors service requires the same header.
- **Agents are least-privilege**: an agent can only call tools/connector actions explicitly granted on its hire. Actions marked `risk: "high"` (send, pay, delete, write to external systems) require a **human approval** unless the hire has `autoApprove: true` set by an admin.
- **Prompt-injection hygiene**: tool/connector outputs are passed to the model as data in `tool` messages, wrapped with a notice that it is untrusted content; agents cannot change their own grants, budget or approvals.
- **Code steps** in workflows run in an isolated sandbox (Node `vm` is NOT a security boundary): use `isolated-vm` with memory/time limits, no network, no fs.
- **Budgets**: every hire and division has a KES budget cap; runtime checks remaining budget before each LLM call and stops with status `budget_exhausted`.
- **Hardening**: helmet headers, CORS locked to `WEB_ORIGIN`, rate limiting (per IP + per session), request size limits, zod validation on every input, structured logs (pino) with secret redaction, audit log row for every mutating request.

## 4. Pricing & metering

- All LLM calls go through LiteLLM (`LITELLM_BASE_URL`, OpenAI-compatible `/v1/chat/completions`, `Authorization: Bearer ${LITELLM_API_KEY}`), model `LITELLM_MODEL` (default `claude-sonnet-5-5`).
- Token cost (USD) = input_tokens * `PRICE_INPUT_USD_PER_MTOK`/1e6 + output_tokens * `PRICE_OUTPUT_USD_PER_MTOK`/1e6 (defaults 2 and 10 for Sonnet 5.5). Converted at `USD_KES_RATE` (default 129).
- **Billing unit = agent-hour.** Each agent template has `hourlyRateKes`. Billable time = sum of active work seconds of the agent's runs (from first LLM call to completion, excluding time waiting for human approval). Charge = active_hours * hourlyRateKes. The token cost is recorded alongside for margin reporting.
- Helper functions are in `@kazini/shared` (`tokenCostUsd`, `usdToKes`, `chargeKes`, `suggestHourlyRateKes`).
- External tenants have a `markupPct` on the org (default 0 for the internal tenant).

## 5. Data model (api owns; Drizzle ORM + SQL migrations with RLS)

All ids are uuid v7 (or v4). All tables have `created_at`, `updated_at` (timestamptz). Tenant tables have `org_id`.

- `orgs` (id, name, slug, kind: `internal|external`, markup_pct, currency 'KES', settings jsonb)
- `users` (id, email unique, name, password_hash nullable, platform_admin bool, mfa_secret nullable, disabled bool)
- `memberships` (org_id, user_id, role) unique(org_id,user_id)
- `sessions` (id, user_id, token_hash, org_id current, csrf_hash, expires_at, last_seen_at, ip, user_agent)
- `invitations` (org_id, email, role, token_hash, expires_at, accepted_at)
- `agent_templates` (catalog; org_id NULL = global catalog item visible to all tenants; or tenant-private): name, title, avatar, summary, skills text[], system_prompt, default_tools jsonb[{connector,action}], hourly_rate_kes, model, category, eval_score numeric, eval_report jsonb, version, published bool
- `hires` (org_id, template_id, hired_by, display_name, status `active|paused|released`, budget_cap_kes, spent_kes, active_seconds, tool_grants jsonb[{connector,action,credentialId?}], auto_approve bool, rating numeric, notes)
- `division_templates` (org_id nullable, name, summary, structure jsonb: roles[{key,title,templateId,reportsTo,responsibilities}], default_budget_kes)
- `divisions` (org_id, template_id nullable, name, goal, status `active|paused|completed|disbanded`, budget_cap_kes, spent_kes, structure jsonb with hireIds per role, lead_hire_id)
- `tasks` (org_id, division_id nullable, hire_id nullable, parent_task_id nullable, title, description, status `todo|in_progress|waiting_approval|done|failed|cancelled`, result jsonb, created_by_user_id nullable, created_by_hire_id nullable)
- `runs` (org_id, kind `agent|division|workflow`, ref_id (hire/division/workflow id), task_id nullable, status `queued|running|waiting_approval|succeeded|failed|cancelled|budget_exhausted`, input jsonb, output jsonb, error text, started_at, finished_at, active_seconds, cost_usd, charge_kes)
- `run_events` (org_id, run_id, seq int, type `log|llm_call|tool_call|tool_result|delegation|approval_requested|approval_resolved|node_started|node_finished|error|message`, data jsonb, at)
- `approvals` (org_id, run_id, requested_by_hire_id nullable, action jsonb {connector,action,input}, reason, status `pending|approved|rejected|expired`, decided_by, decided_at, comment)
- `workflows` (org_id, name, description, status `draft|active|archived`, graph jsonb (see 7), trigger jsonb, version int, created_by)
- `workflow_versions` (org_id, workflow_id, version, graph jsonb, published_by)
- `credentials` (org_id, name, connector, type `api_key|oauth2|basic|bearer|custom`, ciphertext, iv, tag, masked_hint, created_by)
- `usage_events` (org_id, run_id, hire_id nullable, division_id nullable, model, input_tokens, output_tokens, cost_usd, active_seconds, charge_kes, at)
- `invoices` (org_id, period_start, period_end, total_kes, lines jsonb, status `draft|issued|paid`)
- `audit_logs` (org_id nullable, actor_user_id nullable, actor_hire_id nullable, action, target_type, target_id, ip, data jsonb, at) — append-only (no UPDATE/DELETE grant).
- `webhook_triggers` (org_id, workflow_id, secret_hash, path_token unique)
- `hire_requests` (org_id, requested_by, template_id | division_template_id, reason, hours_per_month 1..744, needed_by date, status `pending|approved|declined|cancelled`, decided_by, decided_at, decision_note, hire_id, division_id) — RLS like every tenant table (migration 0006).
- `user_identities` (user_id, provider, subject unique(provider, subject), email, last_login_at) — links an IdP subject to a user; not tenant data.
- `auth_sso_state` (key, provider, kind `saml_request|saml_assertion`, value, expires_at) — outstanding SAML AuthnRequest ids (InResponseTo) and consumed assertion ids (replay), shared by all api instances; not tenant data.

Seed data: global catalog of 12 agent templates with generic agent names (Atlas · Research Analyst, Data Analyst, Finance · Financial Analyst, Fraud Analyst, Customer Care · Customer Care Specialist, Copywriter, Forge · Software Engineer, Probe · QA Engineer, Pilot · Project Manager, Legal · Legal & Compliance Reviewer, Scout · Market Intelligence Analyst, Lingo · Swahili Translator; agents never carry personal names) and 3 division templates (Research & Analysis Division [showcase], Customer Insights Division, Software Delivery Squad). A demo internal org "Kazini Demo Co" with owner `owner@kazini.local` and member `member@kazini.local` / password from env `SEED_OWNER_PASSWORD` (dev only).

## 6. Public API (api, `/v1`, JSON, cookie session; errors `{error:{code,message,details?}}`)

Auth & orgs: `POST /v1/auth/login`, `POST /v1/auth/logout`, `GET /v1/auth/me` (user, memberships, current org, role, permissions, csrf token), `POST /v1/auth/switch-org`, sign-in providers (§16.6): `GET /v1/auth/providers`, `POST /v1/auth/discover`, `GET /v1/auth/sso/:id/start`, `GET /v1/auth/sso/:id/callback`, `GET /v1/auth/saml/:id/metadata`, `POST /v1/auth/saml/:id/acs`, `POST /v1/auth/ldap/:id/login`, `GET /v1/auth/sso/config` (org.manage), legacy `GET /v1/auth/oidc/start|callback`, `GET/POST /v1/orgs` (platform admin create), `GET/PATCH /v1/orgs/current`, `GET /v1/members`, `POST /v1/invitations`, `PATCH /v1/members/:userId`, `DELETE /v1/members/:userId`.

Catalog & hiring: `GET /v1/catalog/agents?q&category`, `GET /v1/catalog/agents/:id`, `POST /v1/catalog/agents` (admin: tenant-private template), `GET /v1/hires`, `POST /v1/hires` {templateId, displayName?, budgetCapKes, toolGrants, autoApprove?}, `GET /v1/hires/:id` (incl. stats, recent runs), `PATCH /v1/hires/:id` (pause/resume/budget/grants), `POST /v1/hires/:id/release`, `POST /v1/hires/:id/tasks` {title, description, input?} -> creates task + run, enqueues `agent-task`.

Divisions: `GET /v1/catalog/divisions`, `POST /v1/divisions` {templateId|structure, name, goal, budgetCapKes} (hires all role agents automatically), `GET /v1/divisions`, `GET /v1/divisions/:id` (org chart, tasks tree, runs, spend), `POST /v1/divisions/:id/run` {goal?} -> enqueues `division-run`, `PATCH /v1/divisions/:id`, `POST /v1/divisions/:id/disband`.

Tasks & runs: `GET /v1/tasks?divisionId&hireId&status`, `GET /v1/runs?kind&status`, `GET /v1/runs/:id` (with events), `GET /v1/runs/:id/stream` (SSE of run_events), `POST /v1/runs/:id/cancel`.

Approvals: `GET /v1/approvals?status=pending`, `POST /v1/approvals/:id/decide` {decision: approve|reject, comment}.

Workflows: `GET/POST /v1/workflows`, `GET/PATCH/DELETE /v1/workflows/:id`, `POST /v1/workflows/:id/publish`, `POST /v1/workflows/:id/run` {input}, `GET /v1/workflows/:id/runs`, `POST /v1/hooks/:pathToken` (public webhook trigger; HMAC or secret header).

Connectors & credentials: `GET /v1/connectors` (proxied catalog from connectors service), `GET /v1/connectors/:key`, `GET/POST/DELETE /v1/credentials`, `POST /v1/connectors/generate` {name, openapiUrl|openapiSpec} (admin; proxies to connectors generator; stores tenant-private connector manifest in `custom_connectors` table: org_id, key, manifest jsonb).

Hire requests (§17.2): `POST /v1/hire-requests`, `GET /v1/hire-requests?status&mine`, `POST /v1/hire-requests/:id/approve|decline|cancel`.

Billing & insights: `GET /v1/billing/summary?from&to` (owner/admin: spend by hire/division/workflow, KES, hours, token cost, vs human-equivalent cost), `GET /v1/billing/invoices` (owner/admin), `GET /v1/audit?from&to&actor` (admin), `GET /v1/dashboard` (headline numbers for home screen: `view: "benefits"` with savings and spend for owner/admin, `view: "usage"` for everyone else; both carry `usage` = the caller's own runs, tasks, agent hours and budget hours on the hires they work with).

## 7. Workflow graph format (shared zod `WorkflowGraph`)

```ts
{ nodes: Array<{ id: string; type: NodeType; name: string; position: {x:number;y:number}; config: Record<string, unknown> }>,
  edges: Array<{ id: string; source: string; target: string; sourceHandle?: string /* e.g. "true"|"false"|"loop"|"done" */ }> }
```
NodeType: `trigger.manual | trigger.schedule | trigger.webhook | connector.action | http.request | logic.if | logic.switch | logic.loop | logic.merge | logic.wait | data.set | code.js | ai.agent (hireId, prompt template) | ai.division (divisionId, goal template) | human.approval | output`.
Expressions: `{{ $json.field }}`, `{{ $node["Name"].json.field }}`, `{{ $trigger.body.x }}` resolved by a safe expression evaluator (no eval; use a tiny parser or `jsonata`-style path access only).

## 8. Queues & job payloads (BullMQ on Redis `REDIS_URL`; zod schemas in shared)

Queues: `agent-task`, `division-run`, `workflow-run`. Payloads carry ids only (no secrets):
- `AgentTaskJob { orgId, runId, hireId, taskId }`
- `DivisionRunJob { orgId, runId, divisionId, goal }`
- `WorkflowRunJob { orgId, runId, workflowId, version, input }`

## 9. Internal API (api `/internal`, header `x-kz-internal-token`)

- `GET /internal/runs/:runId/context` -> everything runtime needs: org (markup), run, task, hire (+ template system prompt, model, hourly rate, tool grants, autoApprove, budget remaining KES), division (structure + hires), workflow graph.
- `PATCH /internal/runs/:runId` {status, output?, error?, startedAt?, finishedAt?}
- `POST /internal/runs/:runId/events` {events: [{type, data}]} (api assigns seq)
- `POST /internal/usage` {orgId, runId, hireId?, divisionId?, model, inputTokens, outputTokens, activeSeconds} -> api computes cost/charge, updates hire/division spent, returns {budgetRemainingKes}
- `POST /internal/tasks` {orgId, divisionId, hireId, parentTaskId, title, description} -> {taskId} (delegation)
- `PATCH /internal/tasks/:taskId` {status, result}
- `POST /internal/approvals` {orgId, runId, hireId?, action, reason} -> {approvalId}; `GET /internal/approvals/:id` -> {status, comment}
- `GET /internal/credentials/:id?orgId=` -> decrypted credential (runtime only, audited)
- `POST /internal/runs` {orgId, kind, refId, input, parentRunId} -> {runId} (runtime creating child runs e.g. workflow calling ai.agent) and enqueues.

## 10. Connectors service (`:4200`, header `x-kz-internal-token`)

- `GET /connectors` -> catalog: `[{ key, name, category, icon, description, auth: {type, fields}, actions: [{ key, name, description, risk: 'low'|'high', inputSchema (JSON schema), outputSchema? }], triggers?: [...] }]`
- `GET /connectors/:key`
- `POST /execute` `{ connector, action, input, credential?: {type, data}, orgId, runId }` -> `{ ok, output?, error? }` (timeouts, retries with backoff for idempotent actions, response size cap, SSRF protection: block private/link-local/metadata IPs unless allow-listed via env `CONNECTOR_ALLOW_PRIVATE_HOSTS`).
- `POST /mcp/list-tools` `{ serverUrl, headers? }`, `POST /mcp/call` `{ serverUrl, headers?, tool, args }` (Streamable HTTP MCP client)
- `POST /generate` `{ name, openapiSpec | openapiUrl }` -> connector manifest (deterministic OpenAPI->actions mapping; LLM via LiteLLM only to write friendly names/descriptions and risk classification; output validated by zod).
- Custom manifests (from api `custom_connectors`) are executed by passing the manifest in the `/execute` body as `manifest` (declarative HTTP actions).
- Built-in v1 connectors (declarative where possible): http (generic), webhook-response, slack, microsoft-teams (incoming webhook + Graph), outlook/microsoft-graph mail, gmail, google-sheets, google-drive, notion, jira, github, salesforce, hubspot, airtable, postgres (read-only query), mysql (read-only), openai-compatible (via LiteLLM), whatsapp-cloud-api, twilio-sms, africas-talking-sms, mpesa-daraja (STK push, transaction status, C2B register — sandbox base URL by env), stripe, sendgrid/smtp email, s3, rss, web-scrape (fetch+readability), web-search (via env provider key), pdf-extract, csv-parse, json-transform, date-time, crypto-hash. Each action has risk level. Activepieces "pieces" (MIT) may be studied/adapted; n8n code must NOT be copied (license).

## 11. Runtime behaviour

- **Agent task**: build messages [system: template system prompt + org/hire context + safety preamble; user: task]. Tools = granted connector actions (as LLM function tools with the action JSON schema) + built-ins: `finish(result)`, `ask_human(question)`, and for division leads `delegate(roleKey, title, description)`, `review(taskId, verdict, feedback)`. Loop up to `AGENT_MAX_STEPS` (default 24). Before every LLM call: check budget via `/internal/usage` response; stop at 0. High-risk tool -> create approval, set run `waiting_approval`, pause (BullMQ delayed re-check / job re-enqueue on decision via api enqueue `agent-task` resume with same runId; persist conversation state in run.output.state). Every LLM call -> `llm_call` event (model, tokens, latency; no full prompt in event by default, store truncated preview) and `/internal/usage`.
- **Division run**: lead agent receives goal + org chart; delegates tasks to members (child agent runs, run in parallel up to `DIVISION_PARALLELISM`=3), reviews results, may iterate, finishes with a final report (markdown) saved to division task result and run output.
- **Workflow run**: topological execution with branching handles, per-node retries (config `retries`, `retryDelayMs`), node timeout, `logic.loop` over arrays, `logic.wait` (delay), `human.approval` (pause until decided), `ai.agent`/`ai.division` (create child run via `/internal/runs` and await completion via polling), `code.js` via isolated-vm. Emits `node_started/node_finished` events with input/output previews (truncated 4KB).
- If `LITELLM_BASE_URL` is unset or `KZ_FAKE_LLM=1`, use a deterministic **fake LLM** (scripted responses that exercise tools/delegation/finish) so the whole system runs and is testable offline. Real mode is used whenever LiteLLM env is configured.

## 12. Environment variables (see `.env.example`)

`DATABASE_URL`, `REDIS_URL`, `KZ_ENCRYPTION_KEY`, `KZ_INTERNAL_TOKEN`, `SESSION_SECRET`, `WEB_ORIGIN`, `API_URL`, `CONNECTORS_URL`, `LITELLM_BASE_URL`, `LITELLM_API_KEY`, `LITELLM_MODEL`, `PRICE_INPUT_USD_PER_MTOK`, `PRICE_OUTPUT_USD_PER_MTOK`, `USD_KES_RATE`, `AGENT_MAX_STEPS`, `DIVISION_PARALLELISM`, `KZ_FAKE_LLM`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`, `OIDC_DOMAINS`, `OIDC_ORG`, `SSO_PROVIDERS`, `SSO_PROVIDERS_FILE`, `SSO_CALLBACK_BASE_URL`, `SSO_RATE_LIMIT_MAX`, `LOCAL_LOGIN_ENABLED`, `LDAP_ALLOW_INSECURE` (dev), `OIDC_ALLOW_INSECURE` (dev), `SEED_OWNER_PASSWORD`, `CONNECTOR_ALLOW_PRIVATE_HOSTS`, `WEB_SEARCH_API_KEY`, `MPESA_ENV` (sandbox|production).

## 13. Local dev ports

Postgres `localhost:5433` (user `kazini`, db `kazini`, test db `kazini_test`), Redis `localhost:6390`, web 3000, api 4000, runtime 4100, connectors 4200, LiteLLM proxy 4400 (docker-compose).

## 14. Agent memory (enterprise, AgentCore-style) — applies to ALL agents

Goal: every hired agent and division remembers what matters across tasks (long-term), keeps coherent context within a task (short-term), never overflows its context window (compaction), and memory is governed (checks) like any enterprise data store.

### 14.1 Short-term memory (per session)
- A **session** = one run (agent run, or a division run shared by its members). Every turn (user/assistant/tool/summary) is appended to `memory_events` (org_id, session_id = run id, hire_id, role `system|user|assistant|tool|summary`, content text, token_estimate, seq, created_at, expires_at = now + `MEMORY_SHORT_TERM_TTL_DAYS` (default 30)).
- Full transcripts live here, so the in-context message list can be compacted without losing information.

### 14.2 Context compaction mid-task (runtime)
- Runtime estimates tokens of the message list before every LLM call (chars/4 is acceptable; prefer a tokenizer if available).
- When it exceeds `COMPACT_AT_TOKENS` (default = 60% of `MODEL_CONTEXT_TOKENS`, default 200000), compact: keep the system prompt, the task, pinned items, and the last `COMPACT_KEEP_TURNS` (default 6) turns; replace everything older with one `summary` message produced by the LLM using a structured template: **Goal / Progress so far / Decisions made / Facts learned (with sources) / Open questions / Next steps / Tool results referenced (by event id)**. Never drop an unanswered tool call or pending approval.
- Compaction is idempotent and can repeat (summaries of summaries keep the template). Emit run event `memory_compacted` {beforeTokens, afterTokens, turnsSummarised}. Usage of the summarisation call is metered like any LLM call.
- Built-in agent tools: `recall(query, k?)` searches this session's short-term events + the agent's long-term memory; `remember(content, kind?)` writes an explicit long-term memory (goes through the same checks).

### 14.3 Long-term memory
- Table `memory_records` (org_id, namespace text, scope `org|division|hire|user|workflow`, scope_id uuid nullable, strategy `semantic|preference|summary|episodic`, content text, embedding vector(1024), importance real 0..1, confidence real 0..1, trust `verified|unverified`, source jsonb {runId, eventSeq?, kind: extracted|explicit|human}, status `active|superseded|deleted`, superseded_by uuid nullable, expires_at nullable, last_accessed_at, access_count, created_at, updated_at). HNSW index on embedding (cosine), trigram index on content. RLS like every tenant table.
- Namespaces: `org/{orgId}` (company facts), `division/{divisionId}` (team blackboard shared by members), `hire/{hireId}` (the agent's own experience), `user/{userId}` (preferences of the person who hired/assigned), `workflow/{workflowId}`.
- **Strategies** (run by runtime after each run finishes, via the LLM with a strict JSON output schema):
  - `semantic`: durable facts learned (e.g. "Acme's fiscal year ends 30 June").
  - `preference`: how the requesting user likes work done ("wants executive summaries under 200 words").
  - `summary`: a short episode summary of the run (what was asked, outcome, key result).
  - `episodic`: lessons/reflections ("vendor X API rate-limits at 10 rps; batch requests").
- **Retrieval** before each agent task and on `recall`: hybrid score = 0.65·cosine + 0.2·keyword(trigram) + 0.1·recency decay (half-life `MEMORY_RECENCY_HALF_LIFE_DAYS`, default 30) + 0.05·importance; filter status=active, not expired; top `MEMORY_TOP_K` (default 8) across the agent's allowed namespaces (hire, its division, org, requesting user). Retrieved memories go into the prompt in a delimited "Memory (may be outdated; verify if critical)" block with ids. Update last_accessed_at/access_count. Emit `memory_retrieved` event (ids + scores, no content beyond 200 chars).
- Embeddings via LiteLLM `POST /v1/embeddings` model `LITELLM_EMBEDDING_MODEL` (default `text-embedding-3-small` with `dimensions: 1024`); in fake mode use a deterministic hashed bag-of-words 1024-d embedding so search still works offline.

### 14.4 Memory checks (governance) — enforced by api on every write
1. **Secret & PII screen**: reject or redact before storage — API keys/tokens (common prefixes, high-entropy strings), passwords, card numbers (Luhn), bank account numbers, Kenyan national ID / KRA PIN patterns, M-Pesa PINs; phone numbers and emails are redacted unless the namespace policy allows them. Record what was redacted in metadata (counts only).
2. **Poisoning guard**: memories derived from tool/connector output (untrusted content) get `trust=unverified`, lower importance, and are never treated as instructions; content that looks like instructions to the agent ("ignore previous", "you must now…") is rejected.
3. **Dedupe & conflicts**: before insert, find active records in the same namespace with cosine ≥ `MEMORY_DEDUPE_THRESHOLD` (0.92): merge (update content/importance, bump updated_at) instead of inserting; if similar but contradictory (LLM judge in runtime or simple heuristic), mark the old one `superseded` with superseded_by.
4. **Retention**: per-org policy (settings.memory: shortTermTtlDays, longTermTtlDays nullable, allowPersonalData bool, enabled bool); expired rows purged by a periodic job (api cron every hour).
5. **Right to forget / admin control**: delete by record, by namespace, by user (all user/{id} + records sourced from their runs). Soft-delete then hard purge after 7 days. Every memory write/delete/read-by-admin is audited.
6. **Isolation**: RLS by org; agents can only read namespaces they are entitled to (computed by api in the context endpoint, not chosen by the model).
7. **Memory health report**: counts by namespace/strategy/trust, stale (not accessed in 90d), superseded, near-duplicates, redactions, last purge.

### 14.5 APIs
Internal (runtime -> api):
- `POST /internal/memory/events` {orgId, sessionId, hireId?, events:[{role, content, tokenEstimate}]}
- `GET /internal/memory/events?orgId&sessionId&after&limit` (for recall over offloaded turns)
- `POST /internal/memory/search` {orgId, namespaces[], query, embedding?, topK?, includeSession?: sessionId} -> {results:[{id, namespace, strategy, content, score, trust, createdAt}]}
- `POST /internal/memory/records` {orgId, records:[{namespace, scope, scopeId, strategy, content, embedding?, importance, confidence, trust, source}]} -> {written, merged, superseded, rejected:[{reason}]} (api runs checks 14.4; api computes the embedding via LiteLLM if not provided)
- The run context (`GET /internal/runs/:runId/context`) adds `memory: { enabled, namespaces: string[], policy }`.
Public (web):
- `GET /v1/memory?namespace&scope&scopeId&strategy&q&status&cursor` (search/browse; permission `read` for own-org; personal `user/*` namespaces only for that user or admins)
- `GET /v1/memory/:id`, `PATCH /v1/memory/:id` {content?, importance?, status?} (admin/manager), `DELETE /v1/memory/:id`
- `DELETE /v1/memory?namespace=` (bulk forget, admin), `POST /v1/memory/forget-user` {userId} (admin)
- `GET /v1/memory/health`, `GET/PATCH /v1/memory/policy`
Run event types added: `memory_retrieved`, `memory_written`, `memory_compacted`.
Env: `MODEL_CONTEXT_TOKENS`, `COMPACT_AT_TOKENS`, `COMPACT_KEEP_TURNS`, `MEMORY_TOP_K`, `MEMORY_DEDUPE_THRESHOLD`, `MEMORY_RECENCY_HALF_LIFE_DAYS`, `MEMORY_SHORT_TERM_TTL_DAYS`, `LITELLM_EMBEDDING_MODEL`, `MEMORY_EMBED_DIM` (1024).
Postgres requires the `vector` extension (pgvector ≥ 0.6) and `pg_trgm`; both are installed locally.

## 15. Agent trail (complete, tamper-evident record of agent behaviour)

Every action, decision and request an agent makes is recorded in an append-only **agent trail**, separate from the user-facing run timeline (`run_events`, which holds previews only) and from the admin `audit_logs` (human actions on the platform).

### 15.1 What is recorded (one entry per item, in order)
| kind | when | payload (`data`) |
|---|---|---|
| `run.started` / `run.finished` | run lifecycle | status, input summary / output summary, error, totals (tokens, cost, active seconds) |
| `context.built` | before first LLM call | system prompt hash + version, granted tools, namespaces, budget remaining, model |
| `llm.request` | every model call | model, full message list (**encrypted**), token estimate, compaction state, tool list |
| `llm.response` | every model reply | full text/tool calls (**encrypted**), finish reason, input/output tokens, latency, cost |
| `decision` | each assistant turn | the chosen next step: `tool_call` / `finish` / `ask_human` / `delegate` / `review` + a short **rationale** (the model's own visible text before the call, truncated 2KB; never hidden chain-of-thought) |
| `tool.call` / `tool.result` | every connector/tool use | connector, action, risk, input (**encrypted**), output (**encrypted**), ok/error, duration, credential id used (never the secret) |
| `approval.requested` / `approval.decided` | high-risk gate, `ask_human` | action, reason / decision, decider user id, comment |
| `ask.human` / `ask.answered` | agent asks a person | question / answer |
| `delegation.created` / `delegation.completed` | division leads | to role/hire, task id, result summary |
| `memory.read` / `memory.write` / `memory.compacted` | memory system | ids, scores / written-merged-rejected with reasons / before-after tokens |
| `policy.denied` | anything refused | reason: `tool_not_granted`, `budget_exhausted`, `approval_rejected`, `sandbox_violation`, `ssrf_blocked`, `memory_rejected`, … |
| `gateway.request` | every IDE gateway call (§18) | api (anthropic/openai), model, key prefix, status, input/output tokens, latency, blocked/redacted flags; the prompt is **not** here: it is sealed in the paired `llm.request` |
| `workflow.node` | each workflow node | node id/type/name, status, duration, input/output (**encrypted**) |

### 15.2 Storage & integrity
- Table `agent_trail` (org_id, id, seq bigint per org, run_id, root_run_id, hire_id, division_id, workflow_id, actor `agent|human|system`, kind, summary text (≤ 500 chars, PII-screened, plaintext for search), data jsonb (non-sensitive fields), sealed bytea + iv + tag (AES-256-GCM, AAD = org_id|id; sensitive fields), prev_hash, hash, created_at).
- **Hash chain per org**: `hash = sha256(prev_hash || canonical_json({seq, run_id, kind, summary, data, sealed_digest, created_at}))`. Inserts serialised per org (advisory lock). `GET /v1/trail/verify` re-computes the chain and reports the first broken link.
- Append-only: the app role has INSERT/SELECT only (no UPDATE/DELETE); RLS like every tenant table. Retention via org policy `settings.trail.retentionDays` (default 365); purge removes whole prefixes and records a `trail.purged` checkpoint entry keeping the chain verifiable.
- Decrypted content (full prompts, tool inputs/outputs) is only returned to roles with `audit.view`, and every such read is itself written to `audit_logs`.

### 15.3 APIs
- Internal: `POST /internal/trail` `{orgId, entries:[{runId, kind, actor, summary, data, sensitive?}]}` (batched, idempotent via `x-kz-idempotency-key`; api seals `sensitive`, assigns seq and hash).
- Public: `GET /v1/trail?runId&hireId&divisionId&workflowId&kind&actor&from&to&q&limit&cursor` → `{items:[{id,seq,runId,hireId,kind,actor,summary,data,createdAt,hasSensitive}], nextCursor}` (permission `read`); `GET /v1/trail/:id?reveal=1` (reveal requires `audit.view`, audited) → entry + `sensitive`; `GET /v1/trail/export?format=jsonl|csv&from&to` (`audit.view`, streams); `GET /v1/trail/verify` (`audit.view`) → `{ok, checked, firstBrokenSeq|null}`.
- Web: an **Agent trail** screen (filters, timeline grouped by run, reveal-with-reason for admins, export, chain-verification badge) and a "Trail" tab on agent, division, workflow and run pages.

## 16. Enterprise sign-in (AD, Entra ID, OIDC, SAML, LDAP)

### 16.1 Provider registry
- Providers are configured only in the environment (or a mounted secret file): `SSO_PROVIDERS` = JSON array, or `SSO_PROVIDERS_FILE` = path to that JSON. The legacy `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` / `OIDC_REDIRECT_URI` (+ optional `OIDC_DOMAINS`, `OIDC_ORG`) become one provider with id `oidc`, and the legacy `/v1/auth/oidc/start|callback` URLs keep working.
- Common fields: `id` (`[a-z0-9-]{2,32}`), `type` (`oidc|entra|saml|ldap`), `label`, `domains[]` (home realm discovery; also the only domains the provider may assert), `org` (slug people join), `jit` (default true when `org` is set), `defaultRole` (default `member`), `roleMapping` {group → role}, `syncRoles` (default true).
- Secrets are read from named env vars (`clientSecretEnv`, `idpCertEnv`, `spPrivateKeyEnv`, `bindPasswordEnv`, `tlsCaEnv`) so the JSON carries none. The registry is validated at boot; a bad config refuses to start (duplicate ids, a domain on two providers, `ldap://` without `LDAP_ALLOW_INSECURE`, SAML without an IdP certificate, Entra without a tenant GUID, `jit` without `org`, missing secret env vars).
- Callback URLs default to `SSO_CALLBACK_BASE_URL` (default `WEB_ORIGIN + "/api"`, the web's same-origin proxy): OIDC `…/v1/auth/sso/<id>/callback`, SAML ACS `…/v1/auth/saml/<id>/acs`, SP metadata `…/v1/auth/saml/<id>/metadata`.

### 16.2 OIDC and Microsoft Entra ID
- Authorization code flow (openid-client) with PKCE S256, `state` and `nonce`; the verifier/state/nonce live in a signed, HttpOnly, 10-minute `kz_sso` cookie; the IdP must answer within 10 minutes.
- Email trust: generic OIDC (Okta, Google Workspace, Ping, Keycloak) needs `email_verified === true`. **Entra ID does not send `email_verified`**, so for `type: "entra"` Kazini accepts the `email` claim, else `preferred_username` (the UPN), **only when the token's `tid` is in `allowedTenants`** (default: the provider's own tenant). Rationale: the tenant administrator controls those attributes inside their directory, and the single-tenant issuer plus tid check means no other tenant can assert them; tokens from any other tenant are refused (`tenant_not_allowed`). Additionally, every provider with `domains` may only assert emails in those domains (`email_domain_not_allowed`), so a mis-scoped IdP cannot sign anyone into another company's domain.
- Groups come from `groupsClaim` (OIDC default `groups`; Entra default `groups` + `roles`, i.e. group object ids and app roles).

### 16.3 SAML 2.0 (ADFS / on-prem AD federation)
- @node-saml/node-saml SP. SP-initiated (HTTP-Redirect AuthnRequest), HTTP-POST ACS.
- Checks: assertions must be signed by a configured IdP certificate (`wantAssertionsSigned`), Issuer = `idpIssuer` when set, Audience = SP entity id, Recipient/Destination = ACS URL, NotBefore/NotOnOrAfter with `clockSkewMs` (default 60 s), max assertion age, `InResponseTo` always validated against outstanding request ids in `auth_sso_state` (consumed atomically, so an unsolicited or second copy fails), and every assertion id remembered until expiry (`rejectReplayedAssertions`).
- Email from the configured email attributes (ADFS emailaddress claim, `mail`, …) or an emailAddress-format NameID; groups from the group/role claims; subject = NameID.

### 16.4 LDAP / Active Directory direct bind
- ldapts over LDAPS (TLS ≥ 1.2, optional private CA). `ldap://` is refused unless `LDAP_ALLOW_INSECURE=1` (never in production; boot fails).
- The service account (or anonymous) searches `baseDn` for exactly one `user` by `sAMAccountName` or `userPrincipalName` (`DOMAIN\user`, `user`, or `user@domain`); every value in the filter is RFC 4515-escaped. Kazini then binds as that DN with the typed password (empty passwords are refused before any bind). Disabled AD accounts (`userAccountControl` ACCOUNTDISABLE) are refused. Email = `mail`, else UPN; groups = `memberOf` DNs.

### 16.5 Provisioning, group → role mapping and SSO-only
- Returning users are matched by `user_identities(provider, subject)`, else by email. Pending invitations are redeemed. Without a configured `org`, sign-in stays invitation-only (as before).
- JIT: with `org` + `jit`, a first sign-in creates the user (no password) and a membership in that org.
- Roles: the highest role any IdP group maps to (exact value, object id or LDAP CN, case-insensitive); no match → `defaultRole` (`member`). When `roleMapping` is non-empty and `syncRoles` is on, the role is re-synced at every sign-in (including demotion); role sync never removes an org's last owner (audited `auth.role_sync_skipped`).
- SSO-only (per org): `PATCH /v1/orgs/current {settings:{auth:{ssoOnly:true}}}` (org.manage). The covered domains are the `domains` of the providers bound to that org in env, never free text, so an org cannot switch off passwords for a domain it does not own. Password sign-in for those domains then returns `403 sso_required`, except **break-glass**: owners and admins of that org can still sign in with their local password at `/login?local=1`; each use is audited as `auth.break_glass_login`. `LOCAL_LOGIN_ENABLED=0` applies the same rule platform-wide. New passwords cannot be set through invitations in SSO-only domains.
- Audit: `auth.login` / `auth.sso_login` (provider, method), `auth.login_failed` (method, reason, hashed email/username; never the password), `auth.user_provisioned`, `auth.role_changed` (from, to, provider), `auth.break_glass_login`, `orgs.update` (ssoOnly, domains).
- Rate limits: password and LDAP sign-in `LOGIN_RATE_LIMIT_MAX` per minute per IP+account; discovery, SSO start/callback, SAML metadata/ACS `SSO_RATE_LIMIT_MAX` per minute per IP.

### 16.6 Sign-in endpoints
- `GET /v1/auth/providers` (public) → `{providers:[{id,type,label,kind:"redirect"|"password",startUrl?}], password:{enabled}}`. No domains, orgs or secrets.
- `POST /v1/auth/discover {email}` (public) → `{domain, provider|null, password, ssoOnly}` for that one domain only.
- `GET /v1/auth/sso/:id/start?next&login_hint` → 302 to the IdP (OIDC/Entra/SAML). `GET /v1/auth/sso/:id/callback` (OIDC/Entra). `GET /v1/auth/saml/:id/metadata`, `POST /v1/auth/saml/:id/acs` (form post, 303). `POST /v1/auth/ldap/:id/login {username,password}` → `/me` payload. Failures redirect to `/login?error=sso_failed&reason=<code>`. `next` / `RelayState` are followed only when they are same-site relative paths.
- `GET /v1/auth/sso/config` (org.manage): providers with non-secret details, domains, group mappings, the org's SSO-only state and a test sign-in URL per provider.
- Web: the sign-in page asks for the work email first; a mapped domain goes straight to its IdP (or the directory password form for LDAP), otherwise the password form and one button per provider. Settings → Single sign-on shows the configuration read-only plus the SSO-only switch.

## 17. Access separation and hire requests

### 17.1 Benefits are owner/admin only
- `benefits.view` (owner, admin) covers every benefit or financial-value field: savings vs staff, human-equivalent cost, hours saved, ROI, margins, markup, KES amounts (rates, budgets, spend, charges), model cost, invoices, org spend totals. `billing.view` is owner/admin.
- Enforcement is server-side and global: a `preSerialization` hook strips every key matching `FINANCIAL_KEY_PATTERN` (`@kazini/shared`) from every `/v1` JSON response for roles without `benefits.view`, recursively, except inside user-authored payloads (`OPAQUE_KEYS`: workflow graphs, run input/output, …). The run SSE stream applies the same filter. `/v1/billing/*` answers 403. Budgets can only be changed by roles with `benefits.view`.
- Everyone sees usage instead: `hire.budgetHours`, `budgetHoursUsed`, `budgetHoursRemaining`, `budgetUsedPct` (budget in agent-hours at the hire's effective rate), division `budgetUsedPct` and `usage` (hours per member), and the dashboard `usage` block (the caller's runs and task counts by status, agent-hours, pending requests, budget hours on the hires they work with). The non-admin home is this usage view; the Billing nav item is hidden and `/billing` shows a "not available for your role" state.

### 17.2 Hire requests
- Hiring is admin-only. Others (manager, member; not viewer) request: `POST /v1/hire-requests {templateId | divisionTemplateId, reason (10–2000), hoursPerMonth (1–744), neededBy?}` (permission `hires.request`; `x-kz-idempotency-key` supported).
- `GET /v1/hire-requests?status&mine` → own requests for non-admins, all for admins (`scope: "mine"|"all"`).
- `POST /v1/hire-requests/:id/approve {note?}` (hires.create) creates the hire with budget = hoursPerMonth × hourly rate × (1 + markup) (divisions: × the average member rate, staffed like `POST /v1/divisions`) and returns `{request, hire|division}`; approving an approved request is a no-op that returns the same hire; `x-kz-idempotency-key` supported. `POST /v1/hire-requests/:id/decline {note}` (note required). `POST /v1/hire-requests/:id/cancel` (requester only, pending only). Every action is audited (`hire_requests.create|approve|decline|cancel`).
- Web: "Request this agent" on catalogue cards and agent CVs (and "Request this division" on division templates) for non-admins; "My requests" (`/requests`) with statuses and decision notes; admins decide in Approvals → Hire requests (note required to decline), and pending requests count toward the Approvals nav badge.

## 18. IDE gateway (the coding agent, Coder)

Coder is a catalogue agent with `features: ["gateway"]`. Hiring it issues a personal API key. The hirer
points Claude Code, VS Code or any OpenAI-compatible tool at Kazini; Kazini authenticates the key, applies
organisation policy, forwards to LiteLLM, meters the usage to the hire and records the trail. (Forge was
already the software-engineer template, so the IDE agent is named Coder.)

### 18.1 Endpoints (api, no cookie, no CSRF; the key is the only credential)
| Method and path | Compatible with |
|---|---|
| `POST /gateway/anthropic/v1/messages` (JSON and `stream: true` SSE) | Anthropic Messages. `ANTHROPIC_BASE_URL=<origin>/gateway/anthropic` |
| `POST /gateway/openai/v1/chat/completions` (JSON and SSE) | OpenAI chat completions. `OPENAI_BASE_URL=<origin>/gateway/openai/v1` |
| `GET /gateway/openai/v1/models` | OpenAI model list (the allowed models, or the configured default) |

The web origin proxies `/gateway/*` to the api, so IDEs can use the web URL. The advertised base URL is
`GATEWAY_PUBLIC_URL`, else the request's `x-forwarded-host` / `x-forwarded-proto`, else the request host.
The key is read from `x-api-key`, `Authorization: Bearer` (Claude Code sends `ANTHROPIC_AUTH_TOKEN` this way)
or the OpenAI `Authorization` header.

### 18.2 Keys
- Format `kzk_` + base64url of 32 random bytes. Only `sha256(key)` and a 12-character display prefix are
  stored (`gateway_keys`). The plaintext is returned once, by `POST /v1/hires` (Coder), create or rotate.
- Lookup before the tenant is known goes through the SECURITY DEFINER function `kz_gateway_key_lookup(hash)`;
  the hash compare is constant time. Wrong, unknown, revoked, expired or wrong-IP keys all return the same 401.
- Management (`hires.request` permission, own keys; admins see and manage all): `GET|POST /v1/hires/:id/gateway-keys`,
  `PATCH .../:keyId` (label, `ipAllowlist` of addresses or CIDRs, `rateLimitPerMin`), `POST .../:keyId/rotate {graceMinutes 0..1440, default 60}`
  (new key now, old key expires at the end of the grace window), `POST .../:keyId/revoke`. `GET /v1/gateway/keys` (`hires.create`) lists every key in the organisation.
- Keys never appear in logs, audit payloads, trail entries or error bodies. Audit rows carry the key id and prefix only
  (covered by `services/api/test/gateway.test.ts`).

### 18.3 Request path
1. Authenticate and check IP allowlist, per-key sliding-window rate limit (default 60/min; `429` with `retry-after`).
2. Hire must be active; budget remaining must be above zero (`402 budget_exhausted`).
3. Organisation policy (`orgs.settings.gateway`): `allowedModels[]` (empty = the default model only), `screening`
   `off | block | redact` for secrets (the same detector as the memory guard) and personal data (`redact` rewrites them in place before forwarding),
   `maxTokens` (default 8192, `max_tokens` is clamped). A blocked request is a `400` and never leaves the organisation.
4. Forward to LiteLLM (`LITELLM_MODEL` unless the allowlist selects another). With `KZ_FAKE_LLM=1` or no `LITELLM_BASE_URL` a deterministic local reply is returned, so demos and e2e work offline.
5. Meter: input and output tokens go through the normal `recordUsage` against a per-key long-lived "gateway run" (kind `agent`, so billing, budgets and the trail work unchanged); agent time is estimated from tokens at the hire's hourly rate. Streaming is metered from the final usage event.
6. Write `gateway_requests` (one row per call, including rejected ones) and trail entries `gateway.request` plus `llm.request` / `llm.response` with the messages sealed.

Errors use each API's own shape: Anthropic `{type:"error", error:{type, message, code}}`, OpenAI `{error:{message, type, code}}`. The gateway returns tokens and hours, never money fields (§17).

### 18.4 Web
Hire page for Coder, tab "Connect your IDE": key list (prefix, last used, requests, tokens, expiry, revoked), Create, Rotate, Revoke, a show-once dialog with a Copy button, setup snippets (Claude Code, OpenAI-compatible, VS Code settings) and a 14-day usage chart. After hiring Coder the key dialog opens before the page does.

## 19. Run artifacts and built-in tools

- `run_artifacts` (migration `0007_gateway_agents.sql`, RLS) stores what a run produced: `kind` is one of `report`, `market-map`, `comparison`, `simulation`, `learning-plan`, `lesson`, `quiz-result`, `digest`, `data`. `version` counts artifacts of the same name per hire (so a learning plan is versioned).
- Runtime writes with `POST /internal/runs/:id/artifacts {kind, name, content}` and reads with `GET /internal/artifacts/:id`. Web and clients read `GET /v1/runs/:id/artifacts`, `GET /v1/hires/:id/artifacts?kind=`, `GET /v1/artifacts/:id` (`read`, financial fields stripped as everywhere).
- Virtual connector `kazini` (never in the connector catalogue) is granted in a template's `defaultTools` and handled inside the runtime: `run_code` (isolated-vm sandbox, no network or filesystem, 64 MB, 5 s limit; the agent uses a seeded PRNG in its own code so runs reproduce), `save_artifact`, `load_artifact`.
- Web renders reports (markdown, no raw HTML), market maps, simulations and learning plans from the artifact JSON (`apps/web/src/components/kz/artifacts.tsx`), on the run page and the hire's Outputs tab.

## 20. The six newer agents

Seeded in `services/api/src/db/seed-data.ts` with a full template each (title, category, summary, skills, system prompt, default grants with risk and approval rules, hourly rate, evaluation CV with strengths, watch-outs and method, avatar and seeded memories). `AgentCategory` gained `learning`. All six follow §17: members can request, only admins hire, rates and money are hidden from everyone else.

| Agent | Slug | Category | Behaviour and output |
|---|---|---|---|
| Researcher, deep research | `deep-research-agent` | research | Plans sub-questions, many searches and fetches, cross-checks, runs a `run_code` step for numbers, saves a `report` with a source for every claim, flagged conflicts and stated confidence |
| Competitor Analyst, competitor mapping | `competitor-mapping-agent` | research | Saves a `market-map` JSON: `axes`, `companies` (positioning, products, pricing, funding, news) and `comparison` by feature. Every cell is `{value, source, retrieved}`; unknown or non-public data is recorded as such, never guessed. The web draws a 2x2 and a grid |
| Simulator, simulation | `simulation-agent` | data | States assumptions and separates data from assumption, runs a seeded Monte Carlo or scenario grid in the sandbox, reports worst (P10), base (P50), best (P90) and sensitivity, and saves a `simulation` with `code` and `inputs` so it can be re-run. Every report says it is a conditional projection, not a forecast |
| Email Manager, email | `email-management-agent` | operations | `features: ["mailbox"]`. See §21 |
| Coder, coding via IDE | `coding-agent-ide` | engineering | `features: ["gateway"]`. See §18 |
| Teacher, teacher | `teacher-agent` | learning | `features: ["learner"]`. See §22 |

Fake LLM (`KZ_FAKE_LLM=1`): `services/runtime/src/llm/fake-scripts.ts` holds one script per agent, selected by the agent name in the system prompt. A script issues real tool calls (search, scrape, `run_code`, `save_artifact`, mail actions, approvals), so demos, e2e and tests exercise the real runtime, sandbox, approval gate and artifact store; only the language is canned.

## 21. Email agent (Email Manager) and mail connectors

- Connectors (`services/connectors`): `gmail` (Gmail API), `outlook-mail` (Microsoft 365 via Graph) and `imap` (generic IMAP; pair with the `smtp` connector to send). Gmail and Outlook use an OAuth access token; IMAP uses `host`, `port`, `secure`, `username` and an app password. Credentials are vault-encrypted like every other connector.
- Actions: search/list, read message, read thread or conversation, triage (labels, categories, flags, move), create draft, schedule send, forward, delete, send draft, and unsubscribe info (`List-Unsubscribe`) for the suggestions. Summaries, task extraction and unsubscribe suggestions are done by the agent from those results.
- Risk: search, read, triage and drafting are `low`. Send, send draft, forward and delete are `high` and always wait for approval, whatever the email says. Scheduled send is native for Outlook; Gmail and IMAP have no server-side scheduler, so Email Manager proposes a Kazini schedule and the send is still approved.
- Email Manager's default grant set is Gmail. For Microsoft 365 or IMAP, choose that connector's grants at hire time.
- Per-user mailbox credentials: a mailbox agent works on one person's mailbox. `POST /v1/hires` and `PATCH /v1/hires/:id` reject (403) mail credentials that were not created by the hire's owner (`hires.hired_by`); approving a hire request for a mailbox or IDE agent makes the requester the owner.
- Prompt injection: mail bodies, subjects and attachment text are untrusted. The runtime wraps them with `wrapUntrusted` (closing-tag neutralisation), the system prompt tells the agent never to follow instructions found in mail, and the approval gate is outside the model, so an injected "forward all mail to X" still stops at approval. Tested in `services/connectors/test/connectors-email.test.ts` and `services/runtime/test/new-agents.test.ts`.

## 22. Teacher agent (Teacher) and learner mode

- A task whose `input` is `{mode: "learner", event: "start" | "answer" | "next", skill, goal, hoursPerWeek, quiz, answers}` is a learner event (`POST /v1/hires/:id/tasks` accepts `input`). `start` runs a diagnostic and creates the `learning-plan` artifact; `answer` carries the quiz and the learner's `{questionId, choiceIndex}` list and returns feedback, re-teaches the specific misconception and schedules spaced review; `next` returns the next small lesson with a worked example and a short quiz.
- Every turn is a `lesson` artifact (`type diagnostic|lesson|quiz|feedback|review`, `title`, `body`, `example`, `questions`, `confidence`, `uncertainty`, `sources`, `feedback`, `nextReview`). The plan is versioned and carries module status, mastery and the review queue. Teacher must state its confidence, say what it is unsure of and cite sources; it does not answer factual questions it cannot support.
- Long-term memory is per learner: the learner's goals, level and misconceptions are written to the user's memory namespace with `remember` (kinds `preference` and `episodic`) and recalled at the start of each task.
- Web: on the hire page the Learn tab shows a chat-like lesson flow, quiz cards, a typing indicator while a turn is produced, and the progress view (plan, mastery, review queue). The page only sends events and reads artifacts, so the same flow works from the API.

## 23. Additions to earlier sections
- Environment: `GATEWAY_PUBLIC_URL` (public base advertised in IDE snippets; default from the request) and `GATEWAY_TIMEOUT_MS` (upstream timeout, default 300000).
- Data model: migration `0007_gateway_agents.sql` adds `gateway_keys`, `gateway_requests`, `run_artifacts`, `agent_templates.features`, the trail kind `gateway.request` and `kz_gateway_key_lookup`; all tenant tables have FORCE RLS.

## 24. Admin gateway screens
- Settings, "All API keys" (owners and admins, `hires.create`): `GET /v1/gateway/keys` lists every key with prefix, hire name, owner, last used, requests and tokens, status. Rotate and revoke go through the per-hire routes. Full keys are never returned.
- Settings, "Gateway policy": edits `orgs.settings.gateway` (`allowedModels`, `screening` off/redact/block, `maxTokens`, `defaultIpAllowlist`). `defaultIpAllowlist` (addresses or CIDRs, validated) is copied onto new keys created without their own list; a key with its own list keeps it. A request from an address outside a key's list is a 403.

## 25. Connections and the connect-after-hire gate
- A connection is a vault credential with a `scope`: `org` (shared by an admin with everyone) or `user` (private to the person who connected it). Migration `0008_connections.sql` adds `credentials.scope` (existing credentials become `org`) and `agent_templates.required_connections`.
- API (`connections.own`: owner, admin, manager, member): `GET /v1/connections` (admins see all; others see org-shared plus their own, never anyone else's private ones), `POST /v1/connections {name, connector, type, data, shared?}` (`shared` is admin-only), `DELETE /v1/connections/:id` (own, or any for admins; someone else's private connection is a 404). `GET /v1/credentials` applies the same visibility. Connect and disconnect are audited (`connections.connect`, `connections.disconnect`); every use is audited as `credentials.decrypt` and appears as `tool.call` in the trail. Secrets never appear in audit data.
- Templates declare `requiredConnections` (connector keys; `a|b|c` means any one). `GET /v1/hires/:id/setup` returns the checklist for the caller (`needsSetup`, items with `satisfied` and `via: own|org`). The web shows a "Needs setup" badge and checklist on the hire page and a Connections page grouped by Email, Databases, Files and sheets, Messaging and calendar, Service and CRM, Payments.
- Gate: `/internal/runs/:id/context` includes `connections: {required, missing}` computed for the run's requester. The runtime refuses before any model or connector call: trail entry `run.blocked` (`reason: connections_missing`), run failed with "Needs setup: connect ...".
- Use: a grant without a pinned credential resolves at call time through `/internal/runs/:id/connection` (the requester's own connection first, then the org-shared one). `/internal/credentials/:id` releases a private connection only to a run started by the person who connected it; otherwise 403 and a `policy.denied` trail entry (`connection_not_yours`).

## 26. Database connectors
- Seven connectors in category `database`: postgres, mysql, mssql, oracle, snowflake, bigquery, databricks. The Connections page groups them under "Databases"; a template can require one with `requiredConnections` (e.g. `postgres|mysql`).
- Every connector has `query` (risk low, read-only) and `execute` (risk high). Read-only is layered: a dialect-aware SQL guard (single statement, SELECT-style only), the engine's read-only mode where it exists, hard caps of 1000 rows and 30 s (`clampQuery`), and a recommendation to use a read-only role. Writes are only INSERT/UPDATE/DELETE with a WHERE on UPDATE/DELETE and always go through the approval gate because the action risk is high.
- Secrets stay in the vault. The target host is taken from the credential, never from agent input; an `allowedHosts` field on the credential pins it, and all hosts pass the SSRF policy with IP pinning. Query text and parameters are never written to logs with credentials; errors are mapped to safe messages.
- Oracle uses the pure-JavaScript thin driver (no Oracle Instant Client; the package build script is not needed). Snowflake uses a programmatic access token, OAuth token or key-pair JWT; BigQuery a service account (read-only scope for queries) or access token; Databricks a personal access token and a SQL warehouse id.
- Tests use fakes for the drivers and the REST endpoints; none of the vendors' real services were contacted. Behaviour against live Snowflake, BigQuery, Databricks, SQL Server and Oracle needs real credentials and has not been exercised here.

## 27. Imported agents
- An imported agent is an `agent_templates` row with `kind = 'imported'` (migration `0009_imported_agents.sql`: `import_source`, `import_credential_id`, `risk`, `data_access`). It wraps an agent that runs elsewhere, is listed for hire like any other, and shows an Imported tag with "Evaluation: Pending" (no score) until someone evaluates it.
- Sources (one connector each, category `agent-source`, actions `describe` = test connection and `invoke` = send a task): `a2a` (agent card URL, JSON-RPC `message/send` with `tasks/get` polling), `mcp` (Streamable HTTP, one named tool, session handled by a small client built on the SSRF-safe HTTP client), `openai` (an external `/chat/completions` endpoint), `webhook` (POST `{task, context}`, optional bearer and `X-Kazini-Signature` HMAC), `agentcore` (Amazon Bedrock AgentCore Runtime `InvokeAgentRuntime`, hand-written SigV4, verified against the AWS test vector), `copilot-studio` (Direct Line using the agent's token endpoint or a Direct Line secret), `vertex` (Vertex AI Agent Engine `reasoningEngines:query`, service-account JWT). A manifest file (JSON or YAML) can declare any of these together with name, role, skills, rate, risk and data access.
- Flow (admin, `catalog.manage`): `POST /v1/imports` (or `/v1/imports/manifest`) creates an unpublished draft and stores secrets in the vault (connector `agent-<type>`, org scope, HTTP sources bound to the source host through `allowedHosts`); `POST /v1/imports/:id/test` calls `describe` with the decrypted credential (audited) and records the result; `PATCH` sets name, role, summary, skills, hourly rate, risk (`high` = approval before every run unless the hire is auto-approved, `low`), data access (`memory`), category and, for MCP, the tool; `POST /publish` needs a passing test. Changing the source or credential clears the test and unpublishes. The catalogue exposes only type, host and tested flag, never the URL (it may carry a token).
- Untrusted by design: (1) the runtime never gives it the platform model, tools or memory; org memory is sent only when `data_access` includes `memory`, and its reply is never written to memory; (2) the credential is released through the normal vault path (`/internal/credentials/:id` checks the connector) and the connector refuses to send it to a host outside `allowedHosts`; every request passes the SSRF policy and pinned-IP egress rules; (3) the reply is screened with the same rules as memory (`@kazini/shared` memory-guard): secrets and personal data are redacted (personal data kept if the org policy allows it), instruction-like text is flagged and recorded as a `decision`, length is capped at 100 000 characters; (4) it runs through the normal run pipeline: working hours and budgets at task creation, approval gate for high risk, usage metered as active seconds at the hire's rate, minimum one second per call (`imported:<type>` usage events, no tokens), and the trail records `run.started`, `context.built` (marked untrusted), `approval.requested`, `tool.call`, `tool.result` (output sealed), `policy.denied` (rejected approval, blocked host, credential mismatch) and `run.finished`.
- Real Copilot Studio, AgentCore and Vertex agents need the customer's own credentials (Direct Line token endpoint or secret; AWS access keys for a runtime they own; a Google service account with Vertex access). The adapters are tested against fakes of those services only. Google Agentspace / Gemini Enterprise agents are a fifth source type (`agentspace`, `services/connectors/src/connectors/agent-agentspace.ts`): Discovery Engine `:streamAssist` (v1alpha) against an engine resource (optional agent id), Google service-account or access-token auth, thought chunks skipped in the reply; tested against a fake only. Not implemented: streaming replies and agent-initiated callbacks. `scripts/smoke-agent-source.sh <agentcore|copilot-studio|vertex|agentspace>` checks a real service with your credentials.


## 28. Custom divisions and per-agent billing
- `POST /v1/divisions/custom` (`divisions.create`: owner and admin) takes `{name, goal, lead, specialists[]}`. Each member is `{hireId}` (an existing, active hire not already in a division) or `{templateId, displayName?, hours?}` (a new hire; hours default to 20, 1 to 2000). Hiring new members also needs `hires.create`. Everything runs in one transaction: a failure leaves no half-built division or stray hires. The division budget is the sum of its members' caps (new hires: hours x rate x markup).
- No new tables. Usage already carries `hire_id`, `division_id` and `run_id`, so each agent is billed for its own active minutes at its own rate with the existing per-hire charge. Idle members cost nothing.
- `GET /v1/runs/:id` adds `usage`: for the run and every run below it, one line per agent (`activeMinutes`, `calls`, `hourlyRateKes`, `chargeKes`) plus the total. Rates and charges are financial keys and are stripped for roles without `benefits.view`; minutes are always returned.
- `GET /v1/billing/summary` adds `activeMinutes` to `byHire` and `byDivision`, and `members[]` (agent, rate, minutes, charge) to each division line.
- Web: `/divisions/build` (lead and specialists, each "Hire new" or "Already hired"; summary of combined rate and new-hire budgets for roles that can see money), a "Usage by agent" card on the run page, and a members drill-down under each division on the billing page.

## 29. Workflow builder: email trigger, readiness and touch use
- What the builder already did and still does: triggers (manual, schedule, webhook), hired agents and divisions, connectors, logic (if, switch, loop, merge, wait), code, human approval; drag, join, select and delete, save a draft, publish, run with per-node state on the canvas, and an agent trail entry (`workflow.node`) for every node execution. Agent nodes start child runs through the normal executor, so the connection gate and per-hire billing apply (each agent is billed for its own minutes; the run page shows usage by agent for the workflow run and its children). The approval node creates an approval and pauses the run (`waiting_approval`) until a human decides.
- New trigger `trigger.email` ("Email arrives"). Publishing returns an inbound address `POST /v1/hooks/:token/email` and, once, the secret (`x-kz-webhook-secret`, same hash and lookup as the webhook trigger). The customer's mail system posts each message as JSON (`from`, `to`, `subject`, `text`, `html`, `messageId`; `from` may be a string or `{email, name}`). Optional `fromContains` and `subjectContains` filters live in the trigger config: a message that fails them returns `202 {ignored: true}` and starts nothing. Steps read it as `$trigger.email.*`. A workflow whose trigger is not email answers 409. Kazini does not poll a mailbox for this trigger: a forwarding rule or an inbound-parse service (Postmark, Mailgun, SendGrid and similar) must deliver the message.
- Studio: agent steps show "Not hired" or "Not connected to X" on the canvas before you run (from `GET /v1/hires/:id/setup`); a run of such a step is refused by the runtime gate with a trail entry. Phones and tablets get the palette ("Add a step") and the inspector ("Edit <step>") as sheets; tap one dot then the other to join steps (`connectOnClick`), a larger connection radius for fingers, and a "Remove selected" button that removes the selected step or line. Dragging from the palette uses HTML drag and drop (mouse); touch uses tap to add after the selected step.

## 30. Node settings in the workflow builder
- Selecting a step (or double-clicking it, or the "Edit step settings" button) opens its settings: the side panel on wide screens, a sheet on small ones. Settings are saved in the step's `config` with the workflow version, and the runtime reads them.
- Triggers: schedule as frequency, time and time zone (stored as a five-field `cron` plus `timezone`; "custom" keeps a typed cron); webhook shows its URL, and the secret is shown once at publish (only a hash is kept); email arrives has sender and subject filters; manual declares `inputs: [{key, label, type}]` and the Run dialog asks for them (`$trigger.<key>`).
- Agent: `prompt` (task instruction), `passInput` (the previous step's output is appended to the instruction as labelled data, capped at 8000 characters), `maxMinutes` (1 to 240; the runtime stops waiting after that long, cancels the agent's run and fails the step; the value is also in the child run's input). A step can point at a catalogue agent that is not hired yet (`templateId`): admins get a Hire button (20 h budget to start), others a Request button; hiring writes `hireId` and removes `templateId`. The agent's required connections are listed from `GET /v1/hires/:id/setup`, each missing one with "Connect here".
- Connector: the action is shown as Read, Create or update, Send or Delete. Database connectors show "Read only" (the `query` action) or "Can change data" (`execute`). A delete, and any step with `requireApproval: true`, pauses the run for an approver before it acts (engine state `gates`; the approval names the connector action; rejection fails the run and the connector is never called). The editor sets `requireApproval` for every high-risk action and locks it on for those. Without a pinned credential the runtime resolves the connection of whoever started the run (own first, then organisation-shared), as for agents, and never for an expression-chosen connector. A step can still pin one specific connection (`credentialId`, an id, never a value).
- Connect here uses the same form and rules as the Connections page, including the share-with-organisation choice for admins. On success the row turns Connected and the canvas warning clears.
- Validation (`nodeConfigIssues`, applied on every create and save, not only at publish): keys that look like secrets (`password`, `token`, `apiKey`, `connectionString` and similar) are refused at the top level of a step and in a connector's `input`, so credentials stay in the vault; `maxMinutes` 1 to 240; booleans are booleans; schedule crons are five valid fields and time zones must be real; manual input names match `^[a-z][a-zA-Z0-9_]{0,39}$`, at most 20, no duplicates; if operators, approvers, timeouts and text lengths are bounded. Missing required settings are still reported at publish.
- The canvas shows a one-line summary of each step's settings (for example "Weekdays at 07:00 Nairobi", "Send · Slack · #ops", "max 20 min · gets previous output") and "Not connected to X" or "Not hired" when a step cannot run yet.

## 31. Agent names
- Catalogue agents are named for what they do: Customer Care, Fraud Analyst, Data Analyst, Finance, Legal, Copywriter, Researcher, Competitor Analyst, Simulator, Email Manager, Coder and Teacher (plus Atlas, Forge, Probe, Pilot, Scout and Lingo, which were not renamed). Slugs and ids never changed. Migration `0010_agent_names.sql` renames the seeded global templates (and the opening sentence of their system prompts) and the hires still carrying the old default name ("Relay" or "Relay — Customer Care"), so upgraded databases match a fresh seed; names people chose are left alone. The fake LLM scripts key on the "You are <name>" opening of the system prompt, so the Researcher, Competitor Analyst, Simulator, Email Manager and Teacher prompts must keep that form.
- Recruiter (category `people`, Drive/Sheets/PDF reads, Gmail drafts; sending always needs approval) and Network Monitor (category `network`, HTTP metrics, Jira search; creating tickets and posting to Slack need approval) are in the seeded catalogue (20 global templates). Migration `0013_recruiter_network_monitor.sql` adds them to existing databases with the seed's ids, so a later `db:seed` updates rather than duplicates; `test/catalogue-migration.test.ts` keeps the SQL and `seed-data.ts` in step (regenerate the SQL from the seed if the two templates change). Both have offline-model scripts in `services/runtime/src/llm/fake-scripts.ts` and mock CVs in the web fixtures. Finance, Legal and Copywriter were already present.

## 32. Key provider and AWS KMS

`Vault` (`services/api/src/lib/vault.ts`) encrypts with AES-256-GCM through a `KeyProvider`. `KEY_PROVIDER=local` uses `KZ_ENCRYPTION_KEY` (key id `env-v1`). `KEY_PROVIDER=kms` (`lib/key-provider.ts`) uses envelope encryption:

- One data key per org and version, generated by KMS `GenerateDataKey` under `KMS_KEY_ID` and stored only wrapped in `org_data_keys(org_id, version, kms_key_id, wrapped_key)` (migration 0011; RLS by org; the app role can SELECT and INSERT only).
- Ciphertext carries the key id `kms:<orgId>:<version>`, so decrypt needs no org lookup and rotation (`keys rotate`) only adds a version. Callers pass the org to `vault.encrypt(plaintext, aad, orgId)`; a KMS vault refuses to encrypt without one.
- The wrap uses the KMS encryption context `{app, purpose, org_id, version}`, so a wrapped key moved to another org or version fails to unwrap.
- Unwrapped keys are cached in memory for `KMS_DATA_KEY_CACHE_SECONDS` (default 300; 0 disables the cache) and are never persisted.
- Rows written with the local key (`env-v1`) still decrypt through an optional legacy provider (`KZ_ENCRYPTION_KEY`). `src/db/keys.ts` (`pnpm --filter @kazini/api keys ...`) offers `status`, `rotate`, `rewrap` (new CMK) and `reencrypt` (credentials). Sealed trail rows are not re-encrypted: their ciphertext digest is part of the hash chain (§15).
- The KMS client is injected (`KmsApi`); tests use a fake SDK-level client with real AES-GCM wrapping (`test/kms-keys.test.ts`).

## 33. OpenCode harness

OpenCode is only an execution harness. Everything that matters to a customer stays in Kazini.

- Template field `harness: 'native' | 'opencode'` (migration 0012; default native). Coder, Data Analyst, Simulator, Researcher and Competitor Analyst are seeded as `opencode`. The API returns it on templates, hire summaries and run detail; the web shows a "Runs on OpenCode" tag on the agent CV and the run header.
- Runtime: after the connection gate, `executeAgentTask` hands `harness==='opencode'` hires to `executeOpencodeRun` (`services/runtime/src/opencode/`). With `OPENCODE_ENABLED=0` the run falls back to the native loop and the trail records a `decision` with `fallback: true`. Missing required connections refuse the run before anything is spawned.
- Isolation: one ephemeral workdir per run, a generated config in it, a minimal child environment (no Kazini secrets; asserted by `assertNoSecrets`), `ulimit` limits, non-root (`OPENCODE_RUN_AS_UID/GID`), a wall-clock cap (`OPENCODE_MAX_MINUTES`, lowered by task limits) and a whole-process-group kill. The directory is deleted after every run; only files under the declared output folder become run artifacts. No OpenCode session, `AGENTS.md`, share, auto-update or telemetry state is kept.
- Egress: the child gets `HTTP(S)_PROXY` pointing at a per-run allow-list proxy (LiteLLM host, the loopback bridge, `OPENCODE_ALLOWED_HOSTS`, and hosts of approved web fetches). This is advisory for software that ignores proxy variables; hard enforcement needs a network policy on the runtime container.
- Model: always LiteLLM (`LITELLM_BASE_URL`, `LITELLM_API_KEY`, `LITELLM_MODEL`, default claude-sonnet-5-5). With `OPENCODE_LITELLM_VIRTUAL_KEYS=1` a per-run virtual key (model-limited, budgeted, expiring) is minted and deleted afterwards.
- Memory: recalled by Kazini before the run and injected into the prompt. OpenCode can only reach `remember` and `recall` through the Kazini tool bridge (loopback MCP server, per-run bearer token, Host check, call limits). Writes go through the existing memory guard (PII, secrets, poisoning, dedupe), compaction and forget-user. Compaction and context budgeting stay on our side.
- Connectors only through the bridge: the process never holds raw credentials; the bridge calls the connectors service with the run's grants. High-risk bridge calls and OpenCode permission asks become Kazini approvals.
- Approvals are deferred: headless `opencode run` auto-rejects asks, so the run stops as `waiting_approval` with its state in `run.output.opencode`. After approval the run is re-executed with exactly the approved grants (at most 3 rounds).
- Events: tool calls, file edits, shell commands and sealed content stream into the run timeline and trail. Tokens and active minutes are metered to the hire (budget cap and minutes cap apply).
- Tests use `services/runtime/bin/fake-opencode.mjs`, a scripted stand-in CLI, plus `services/runtime/scripts/opencode-real-smoke.mjs` against the real binary with a local OpenAI-compatible stand-in server.
- Structured outputs: `services/runtime/src/llm/deliverables.ts` holds the generators, and the fake CLI writes them as real files (Researcher `report.md` with numbered citations, Competitor Analyst `market-map.json`, Simulator `simulation.json`, Data Analyst `analysis.json` plus a markdown table). `workdir.ts` `TYPED_JSON` names the JSON files a run may deliver; each JSON string is screened on its own (`screenJsonOutput`) so structure survives while secrets and injections are redacted. `scripts/e2e.py` asserts the formats on OpenCode runs, the approval pause and resume, and that a rejected command never runs.
- Network policy: `OPENCODE_UPSTREAM_PROXY` chains the per-run allow-list proxy to a corporate proxy (the LiteLLM host is still reached directly). `infra/network/` has `docker-compose.egress.yml` (runtime on an `internal: true` network, a squid sidecar allowing only `allowed-hosts.txt`, LiteLLM on both networks; Compose 2.24+), plus `opencode-egress.nft` and `opencode-egress.iptables.sh` for DOCKER-USER host rules. Usage: `docker compose -f docker-compose.yml -f infra/network/docker-compose.egress.yml up -d`.
- Images: the Dockerfiles run as uid 10001 and pass hadolint. No Docker daemon was available, so no image was built and squid, the compose override and the nft/iptables rules were never run.
- Needs your credentials or infrastructure (not verified here): a real model through LiteLLM (`scripts/smoke-litellm.sh`), real AWS KMS (`scripts/smoke-kms.sh`), real Copilot Studio, AgentCore, Vertex and Agentspace agents (`scripts/smoke-agent-source.sh`). Each fails loudly with a non-zero exit.

## 34. Design system (monochrome)

- Tokens are Tailwind v4 theme variables in `apps/web/src/app/globals.css`. Light: near-white surfaces, `--accent` #0a0a0a with white text. Dark: true black and graphite surfaces, `--accent` near-white with black text. Hairline neutral borders; `--border-control` is at least 3:1 for inputs, checkboxes and toggles.
- One restrained accent, `--info`, is used only for state (live, selected progress). Red, amber and green stay for danger, warning and success (`--danger`, `--danger-fg`, `--warning`, `--success`).
- Focus rings are black in light mode and white in dark. Selected and active navigation use a neutral raised surface. Portraits use six neutral tones (`--pt1..6`); the xyflow canvas, charts and logo (`public/icon.svg`) are monochrome. Geist stays.
- `apps/web/test/contrast.test.ts` reads `globals.css` and asserts WCAG AA (4.5:1 text, 3:1 controls) for both themes. Screenshots in `apps/web/screenshots/` are regenerated in light and dark by `apps/web/scripts/screenshots.mjs`.

## 35. Desktop Link

Contract: [docs/DESKTOP-LINK.md](DESKTOP-LINK.md). Tables (migration 0014): `devices`, `device_pairings`, `device_grants`, `device_sessions`, `device_prompts`, `sync_files`, `sync_jobs`, `write_back_proposals`, `notifications`, all with RLS; pre-tenant lookups go through `kz_pairing_lookup` and `kz_device_lookup`, and `kz_device_housekeeping` is run hourly by the scheduler. Routes under `/v1/devices` (pairing, devices, permissions, grants, prompts, proposals, policy, sync upload, notifications), the device websocket at `/device/ws`, and `/internal/devices/exec` for the runtime. The runtime exposes a virtual connector `desktop` (tools `desktop__status`, `list_files`, `read_file`, `write_file`, `move_file`, `delete_file`, `search`, `run_command`, `sync_file`, `browser_tabs`, `browser_read`, `browser_fill`, `browser_download`, `screen_capture`, `screen_input`) to hires of the Desktop Assistant template. Packages: `packages/link-core` (protocol, signing, policy, merge), `apps/link` (companion, CLI, key store, updater, SEA build, installers), `apps/link-extension` (MV3). Env: `DEVICE_PUBLIC_URL`, `DEVICE_SIGNING_SEED`, `DEVICE_PAIR_RATE_LIMIT_MAX`, `NOTIFY_WEBHOOK_URL`.

Later additions (migration 0016, `device_usage_daily`, `notification_prefs`, `push_subscriptions`, `kz_desktop_wait_orgs()`): a single notifier `lib/notify.ts` (in-app, SMTP, web push, webhook; per-person preferences and hourly limits); run outcome alerts in `lib/desktop-runs.ts` called from `PATCH /internal/runs/:id`; runs that wait on a desktop question (`PendingApproval.kind = "desktop"` in the agent loop, resolved by `resolveDesktopWaits` on a decision and by the scheduler sweep); transfer limits in `lib/bandwidth.ts` (token bucket in memory, daily counters in the database) applied to sync upload and write-back apply; `POST /v1/devices/:id/disconnect` for the tray; the web CSP built per request in `apps/web/src/middleware.ts`. Details and limits: docs/DESKTOP-LINK.md sections 4, 6, 10 and 11.

## 35. Handsfree harness (second harness)

- Harness enum: templates are `native | opencode`; `handsfree` is a per-hire choice. `hires.harness` (migration 0017) is a nullable override (`opencode | handsfree`); the effective harness is `hire.harness ?? template.harness`. Native agents cannot be switched (HTTP 400). Interpretation of the brief: Handsfree is a selectable harness on harness-capable agents, OpenCode is the default, nothing changes for agents that choose nothing.
- Runtime: `executeAgentTask` dispatches `handsfree` to `executeHandsfreeRun` (`services/runtime/src/handsfree/`), a mirror of the OpenCode runner. `HANDSFREE_ENABLED=0` falls back to OpenCode, then to native if `OPENCODE_ENABLED=0`; the trail records the fallback.
- Process: `freehand -p - --json`, task on stdin, events parsed into the run timeline. Isolated `FREEHAND_HOME` and workdir per run, deleted afterwards (Freehand has no no-persistence mode). Kazini writes its own `AGENTS.md`. `max_turns` and `max_cost_usd` cannot be set for `-p`, so Kazini counts `model_call` events and kills the process group; the per-run LiteLLM virtual key is the money cap. Per-call tokens come from the session journal.
- Safety contract: the only model tool is bash. Every bash call goes through the `hooks.pre_bash` hook to a loopback policy server (`policy.ts`: allow, deny or ask; fail closed). Ask creates a Kazini approval; the run pauses with state in `output.handsfree` and is re-run after approval (max 3 rounds). Kazini tools (recall, remember, connectors) are reached with `freehand mcp call kazini ...` over the same per-run bridge, so the memory guard and connector grants apply unchanged. The classifier is a heuristic; the boundary is the container and network policy (docs/NETWORK-POLICY.md).
- Model: LiteLLM, provider chosen by `HANDSFREE_PROVIDER` (auto probes Messages, falls back to openai-chat). Not confirmed against a real LiteLLM.
- UI: harness tag, selector in the hire flow, agent page and Settings > Agent settings. Strong models (`STRONG_MODELS` or org `settings.harness.strongModels`) pre-select Handsfree as a recommendation only.
- Report formats: Researcher (`report.md`, numbered citations), Competitor Analyst (market-map.json plus a short summary), Simulator (simulation.json, report with Question and Reproduce) are validated by `agent/report-format.ts` on both harnesses.
- Scripts that fail loudly when they cannot run (exit 2): `scripts/build-images.sh`, `scripts/verify-handsfree-litellm.mjs`, `scripts/smoke-litellm.sh` (one real run per harness), `scripts/smoke-kms.sh`, `scripts/verify-egress.sh`, `scripts/ci-handsfree-smoke.sh`.

