# Kazini

**Hire AI agents the way you hire people.** Kazini is an enterprise platform where staff browse a catalogue of
AI agents, read their CVs, hire them by the hour, give them tasks, and assemble whole **divisions** (a lead
plus specialists with a reporting structure) to solve a problem together. A visual **workflow studio**
(n8n-style, built from scratch) connects agents to 33 business systems. Every agent has long- and short-term
**memory**, and every action, decision and request is written to a tamper-evident **agent trail**.

All model traffic goes through **LiteLLM** (default model `claude-sonnet-5-5`), so the model and provider are
configuration, not code. Agents are priced per hour from real token usage; billing shows owners and admins
spend against the cost of doing the same hours with staff. Everyone else sees usage (hours, tasks, budget
hours), never money. People sign in with Microsoft Entra ID, any OIDC provider, SAML (ADFS) or Active
Directory (LDAPS), with group-based roles.

---

## Contents

- [Architecture](#architecture)
- [Quick start with Docker](#quick-start-with-docker)
- [Run locally without Docker](#run-locally-without-docker)
- [Configuration](#configuration)
- [Single sign-on](#single-sign-on)
- [Connect your IDE (coding agent)](#connect-your-ide-coding-agent)
- [The newer agents](#the-newer-agents)
- [Using the app](#using-the-app)
- [Testing](#testing)
- [Project layout](#project-layout)
- [OpenCode harness](#opencode-harness)
- [Desktop Assistant and Kazini Link](#desktop-assistant-and-kazini-link)
- [Security model](#security-model)
- [Before production](#before-production)

---

## Architecture

```
            ┌──────────── web (Next.js 15) :3000 ────────────┐
            │  /api/* is proxied to the API                  │
            └───────────────────────┬────────────────────────┘
                                    │ session cookie + CSRF
                          ┌─────────▼─────────┐
                          │   api (Fastify)   │ :4000  auth, RBAC, hires, divisions,
                          │                   │        workflows, memory, billing, trail
                          └──┬──────────┬─────┘
             Postgres 16 ◄───┘          └───► Redis (BullMQ queues)
             + pgvector                              │
             (RLS per org)                  ┌────────▼────────┐
                                            │ runtime (worker) │ :4100  agent loop, division
                                            │                  │        orchestrator, workflow engine
                                            └──┬───────────┬───┘
                                   LiteLLM ◄───┘           └───► connectors (Fastify) :4200
                                (claude-sonnet-5-5)                33 connectors / 86 actions
```

| Service | Tech | Role |
| --- | --- | --- |
| `apps/web` | Next.js 15, React 19, Tailwind v4, xyflow, TanStack Query | The whole user interface |
| `services/api` | Fastify 5, Postgres (SQL migrations), Drizzle | Public API and source of truth; the only service that talks to Postgres |
| `services/runtime` | BullMQ worker | Runs agent tasks, division runs and workflows; calls LiteLLM and connectors |
| `services/connectors` | Fastify | Integrations (Slack, Gmail, Jira, M-Pesa, Salesforce, HTTP, web scrape, …) with credentials decrypted only at call time |
| `packages/shared` | TypeScript + zod | Contracts shared by every service: schemas, roles and permissions, node types, queues |

The full contract between services is in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

---

## Quick start with Docker

Needs Docker with Compose v2.

```bash
cp .env.example .env
```

Fill these in `.env`:

```bash
KZ_ENCRYPTION_KEY=$(openssl rand -base64 32)   # vault key for credentials and sealed trail content
KZ_INTERNAL_TOKEN=$(openssl rand -hex 32)      # service-to-service secret
SESSION_SECRET=$(openssl rand -hex 32)
ANTHROPIC_API_KEY=sk-ant-...                   # used by the LiteLLM container
LITELLM_API_KEY=$(openssl rand -hex 16)        # master key for your LiteLLM proxy
SEED_OWNER_PASSWORD=choose-a-strong-one        # only needed for demo data
```

No model key yet? Set `KZ_FAKE_LLM=1` and agents will run against a built-in offline fake model.

```bash
docker compose up -d --build          # Postgres, Redis, LiteLLM, migrations, api, runtime, connectors, web
docker compose run --rm seed          # optional: two demo organisations with agents, runs and memories
```

Open **http://localhost:3000**. With demo data, sign in as `owner@kazini.local` (or `member@kazini.local`)
with your `SEED_OWNER_PASSWORD`.

Ports: web 3000, api 4000, LiteLLM 4400. Runtime and connectors stay on the internal network.

---

## Run locally without Docker

### Prerequisites

- Node.js 22+ and pnpm 10 (`corepack enable`)
- PostgreSQL 16 with the **pgvector** extension (`apt install postgresql-16-pgvector`, or `brew install pgvector`)
- Redis 7
- A LiteLLM proxy, or `KZ_FAKE_LLM=1`

### 1. Install

```bash
pnpm install
pnpm build            # builds shared first, then every service and the web app
```

### 2. Database

```bash
createuser -s kazini                  # owner role used for migrations
createdb -O kazini kazini
createdb -O kazini kazini_test        # only needed for the test suites
psql -d kazini      -c "create extension if not exists vector; create extension if not exists pg_trgm;"
psql -d kazini_test -c "create extension if not exists vector; create extension if not exists pg_trgm;"
```

Migrations create a second, non-superuser role `kazini_app` that the API uses at runtime, so row-level
security always applies. If your Postgres uses password auth, set `KZ_APP_DB_PASSWORD` and the migration
sets that password for you.

### 3. Environment

```bash
cp .env.example .env
```

Fill in the secrets as in the Docker section, then point the URLs at your local services:

```bash
DATABASE_URL=postgres://kazini@localhost:5432/kazini
DATABASE_URL_TEST=postgres://kazini@localhost:5432/kazini_test
REDIS_URL=redis://localhost:6379
API_URL=http://localhost:4000
CONNECTORS_URL=http://localhost:4200
LITELLM_BASE_URL=http://localhost:4400     # or leave empty and set KZ_FAKE_LLM=1
```

### 4. Migrate and seed

```bash
set -a; source .env; set +a
pnpm db:migrate
pnpm db:seed          # optional demo data
```

### 5. Start everything

For development with hot reload, in one terminal:

```bash
set -a; source .env; set +a
pnpm dev              # api :4000, runtime :4100, connectors :4200, web :3000
```

Or start built services separately, one per terminal (each after `set -a; source .env; set +a`):

```bash
pnpm --filter @kazini/api start
pnpm --filter @kazini/connectors start
pnpm --filter @kazini/runtime start
API_URL=http://localhost:4000 NEXT_PUBLIC_KZ_MOCK=0 pnpm --filter @kazini/web start
```

Health checks: `curl localhost:4000/healthz`, `localhost:4100/healthz`, `localhost:4200/healthz`.

### Design preview without a back end

```bash
NEXT_PUBLIC_KZ_MOCK=1 pnpm --filter @kazini/web dev
```

The web app then serves realistic mock data with the same shapes as the real API. Keep this **off**
(`NEXT_PUBLIC_KZ_MOCK=0`) whenever you run against the real API. A leftover `apps/web/.env.local` with
`NEXT_PUBLIC_KZ_MOCK=1` silently switches you to mock data.

### Running LiteLLM yourself

```bash
pip install 'litellm[proxy]'
ANTHROPIC_API_KEY=sk-ant-... LITELLM_MASTER_KEY=$LITELLM_API_KEY \
  litellm --config infra/litellm/config.yaml --port 4400
```

To use a different model or provider, add it to `infra/litellm/config.yaml` and change `LITELLM_MODEL`.
Update `PRICE_INPUT_USD_PER_MTOK` and `PRICE_OUTPUT_USD_PER_MTOK` so hourly prices stay accurate.

---

## Configuration

Every setting has a default in [`.env.example`](.env.example). The important ones:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Owner connection, used for migrations; the API derives the `kazini_app` connection from it |
| `KZ_APP_DB_PASSWORD` | Password for the `kazini_app` role (password-auth Postgres) |
| `REDIS_URL` | Queues for agent tasks, division runs and workflows |
| `KEY_PROVIDER` | `local` (default) or `kms`. See "Encryption keys and AWS KMS" below |
| `KZ_ENCRYPTION_KEY` | 32-byte base64 AES-256-GCM key for the credential vault and sealed trail content (`local`); with `kms` it is only the legacy key for old rows |
| `KMS_KEY_ID`, `AWS_REGION`, `KMS_ENDPOINT` | AWS KMS customer master key, region and optional endpoint (`KEY_PROVIDER=kms`) |
| `KZ_INTERNAL_TOKEN` | Shared secret between api, runtime and connectors |
| `SESSION_SECRET` | Session signing secret |
| `LITELLM_BASE_URL`, `LITELLM_API_KEY`, `LITELLM_MODEL` | Model gateway (default model `claude-sonnet-5-5`) |
| `KZ_FAKE_LLM` | `1` = offline fake model for demos and tests |
| `PRICE_INPUT_USD_PER_MTOK`, `PRICE_OUTPUT_USD_PER_MTOK`, `USD_KES_RATE` | Turn token usage into hourly prices in KES |
| `HUMAN_HOURLY_RATE_KES` | Used for the "vs. doing it with staff" comparison |
| `SSO_PROVIDERS` / `SSO_PROVIDERS_FILE` | Sign-in providers as JSON (Entra ID, OIDC, SAML, LDAP). See [Single sign-on](#single-sign-on) |
| `SSO_CALLBACK_BASE_URL` | Public base the IdP returns to. Default `WEB_ORIGIN` + `/api` |
| `SSO_RATE_LIMIT_MAX` | Per-IP limit per minute on discovery, SSO start/callback and the SAML ACS (default 30) |
| `LOCAL_LOGIN_ENABLED` | `0` turns off local passwords everywhere; owners and admins keep break-glass at `/login?local=1` |
| `LDAP_ALLOW_INSECURE`, `OIDC_ALLOW_INSECURE` | Development only (refused in production): allow `ldap://` and `http://` issuers |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`, `OIDC_DOMAINS`, `OIDC_ORG` | Legacy single OIDC provider; still works and becomes provider `oidc` |
| `GATEWAY_PUBLIC_URL` | Public base URL shown in the IDE setup snippets. Default: taken from the request (`x-forwarded-host`), so the web origin works behind the proxy |
| `GATEWAY_TIMEOUT_MS` | Upstream timeout for IDE gateway calls (default 300000) |
| `LOGIN_RATE_LIMIT_MAX` | Password and directory sign-in attempts per minute per IP and account (default 5) |
| `LITELLM_EMBEDDING_MODEL`, `MEMORY_*`, `COMPACT_AT_TOKENS` | Agent memory: embeddings, retrieval, dedupe and mid-task compaction |
| `WEB_SEARCH_API_KEY`, `MPESA_ENV` | Connector settings |
| `CONNECTOR_ALLOW_PRIVATE_HOSTS` | Leave empty. Outbound calls to private networks are blocked unless a host is listed here |

---

## Single sign-on

Kazini signs people in with any mix of these, configured in `SSO_PROVIDERS` (a JSON array) or in a file
named by `SSO_PROVIDERS_FILE`. Each provider gets its own button on the sign-in page. People type their work
email first; if its domain belongs to a provider (`domains`), they go straight to it.

Fields every provider takes:

| Field | Meaning |
| --- | --- |
| `id`, `type`, `label` | `type` is `entra`, `oidc`, `saml` or `ldap`. `id` appears in URLs (`/v1/auth/sso/<id>/…`) |
| `domains` | Email domains routed here. The provider may only sign in emails in these domains |
| `org` | Slug of the workspace people join on first sign-in (just-in-time provisioning). Without it, only invited people can sign in |
| `jit` | Create users on first sign-in (default `true` when `org` is set) |
| `roleMapping` | IdP group or claim → `owner`, `admin`, `manager`, `member` or `viewer`. The highest match wins |
| `defaultRole` | Role when no group matches (default `member`) |
| `syncRoles` | Re-apply the mapping at every sign-in, including demotions (default `true`; the last owner is never demoted) |

Secrets never go in the JSON: name an environment variable instead (`clientSecretEnv`, `idpCertEnv`,
`bindPasswordEnv`, `tlsCaEnv`). The API refuses to start on an invalid configuration.

**Microsoft Entra ID (Azure AD).** Register a single-tenant web app, add the redirect URI
`https://<web>/api/v1/auth/sso/entra/callback`, create a client secret, and (for roles) add the `groups`
claim or app roles to the ID token.

```json
[{ "id": "entra", "type": "entra", "label": "Microsoft Entra ID",
   "tenantId": "8f3c1d2e-4b5a-4c6d-9e8f-0a1b2c3d4e5f", "clientId": "6a1f0c3e-…", "clientSecretEnv": "ENTRA_CLIENT_SECRET",
   "domains": ["corp.example.co.ke"], "org": "kazini-demo",
   "roleMapping": { "<object id of Kazini-Admins>": "admin", "Kazini.Manager": "manager" } }]
```

Entra does not send `email_verified`. Kazini therefore trusts the `email` claim, or `preferred_username` (the
UPN) when there is no `email`, **only for tokens whose tenant (`tid`) is in `allowedTenants`** (default: the
app's own tenant), and only for the listed `domains`. Your tenant administrator controls those attributes;
tokens from any other tenant are refused. Use one provider per tenant.

**Okta, Google Workspace, Ping, Keycloak (OIDC).** Redirect URI `https://<web>/api/v1/auth/sso/<id>/callback`.
Only emails the IdP marks `email_verified: true` are accepted.

```json
[{ "id": "okta", "type": "oidc", "label": "Okta", "issuer": "https://acme.okta.com",
   "clientId": "0oa9…", "clientSecretEnv": "OKTA_CLIENT_SECRET", "scopes": "openid email profile groups",
   "domains": ["acme.co.ke"], "org": "acme-retail", "roleMapping": { "kazini-admins": "admin" } }]
```

**ADFS or another SAML 2.0 IdP.** Give the IdP the SP metadata at
`https://<web>/api/v1/auth/saml/<id>/metadata` (entity id = that URL, ACS = `…/acs`). Send the email
(`emailaddress` claim or an emailAddress NameID) and, for roles, group claims. Assertions must be signed;
Kazini checks the signature, issuer, audience, recipient, validity window, `InResponseTo` and replays.

```json
[{ "id": "adfs", "type": "saml", "label": "Corporate AD (ADFS)",
   "entryPoint": "https://adfs.corp.example.co.ke/adfs/ls/", "idpIssuer": "http://adfs.corp.example.co.ke/adfs/services/trust",
   "idpCertEnv": "ADFS_SIGNING_CERT", "domains": ["corp.example.co.ke"], "org": "kazini-demo",
   "roleMapping": { "Kazini Managers": "manager", "Kazini Admins": "admin" } }]
```

**Active Directory over LDAPS (username and password).** Kazini looks the user up by `sAMAccountName` or
`userPrincipalName` with a read-only service account, then binds as the user to check the password, and reads
`memberOf` for roles. Only `ldaps://` is accepted.

```json
[{ "id": "ad", "type": "ldap", "label": "Active Directory",
   "url": "ldaps://dc1.corp.example.co.ke:636", "baseDn": "DC=corp,DC=example,DC=co,DC=ke",
   "bindDn": "CN=svc-kazini,OU=Service Accounts,DC=corp,DC=example,DC=co,DC=ke", "bindPasswordEnv": "AD_BIND_PASSWORD",
   "tlsCaEnv": "AD_CA_PEM", "domains": ["corp.example.co.ke"], "org": "kazini-demo",
   "roleMapping": { "CN=Kazini Admins,OU=Groups,DC=corp,DC=example,DC=co,DC=ke": "admin" } }]
```

**SSO only.** In Settings → Single sign-on an admin can turn off local passwords for the workspace's SSO
domains. Owners and admins keep a **break-glass** password sign-in at `/login?local=1` for when the IdP is
down; every use is written to the audit log as `auth.break_glass_login`. Every sign-in, failure and role
change is audited, and every sign-in path is rate limited.

---

## Connect your IDE (coding agent)

Hire **Coder** (Coding Agent, IDE gateway) from the catalogue. Hiring shows your personal API key once; it is stored
only as a hash, so copy it then. Rotate or revoke it any time on the agent's **Connect your IDE** tab, which also has
the usage chart and copy-paste snippets.

```bash
# Claude Code
export ANTHROPIC_BASE_URL="https://<your-kazini>/gateway/anthropic"
export ANTHROPIC_AUTH_TOKEN="kzk_..."
claude

# Any OpenAI-compatible tool (Continue, Cline, Aider, the OpenAI SDKs)
export OPENAI_BASE_URL="https://<your-kazini>/gateway/openai/v1"
export OPENAI_API_KEY="kzk_..."
```

For VS Code extensions that take a custom provider, set the base URL to the OpenAI-compatible one, the API key to
your `kzk_` key and the model to `kazini`. Endpoints: `POST /gateway/anthropic/v1/messages` (streaming supported),
`POST /gateway/openai/v1/chat/completions`, `GET /gateway/openai/v1/models`.

Security model, in short:

- A key is `kzk_` plus 32 random bytes. Kazini keeps only its SHA-256 and the first 12 characters; compares are constant time.
- Keys are per hire and per person. Admins can see and revoke every key. A key can have an IP allowlist and a per-minute limit (default 60).
- Rotation gives a new key immediately and keeps the old one alive for a grace window (default 60 minutes).
- Usage counts against the hire's budget hours; an exhausted budget returns `402`, a rate limit returns `429` with `retry-after`.
- Organisation policy applies to every request: allowed models, secret and personal-data screening (block or redact) and a token cap. Set it under `settings.gateway` on the organisation.
- Every call writes a trail entry with the prompt sealed (reveal needs a reason, as for any trail entry). Keys never appear in logs, audit rows or the trail.
- With `KZ_FAKE_LLM=1` the gateway answers locally, so you can try the setup without a model.

Admins manage all keys (Settings, All API keys) and the policy, including a default IP allowlist for new keys (Settings, Gateway policy).

Details: [docs/ARCHITECTURE.md section 18](docs/ARCHITECTURE.md).

---

## The newer agents

| Agent | Name | Category | What you get |
| --- | --- | --- | --- |
| Deep research | Researcher | research | A cited report: sub-questions, cross-checked sources, conflicts flagged, confidence stated |
| Competitor mapping | Competitor Analyst | research | A market map (2x2 and grid) and a feature comparison; every cell has a source URL and retrieval date |
| Simulation / what-if | Simulator | data | Assumptions, a seeded Monte Carlo in the sandbox, worst/base/best and sensitivity. A projection, never a forecast; the model and inputs are saved so it can be re-run |
| Email | Email Manager | operations | Triage, labels, summaries, drafted replies, tasks and unsubscribe suggestions. Sending, forwarding and deleting need approval |
| Coding (IDE) | Coder | engineering | See above |
| Teacher | Teacher | learning | Diagnostic, personal plan, small lessons, quizzes, feedback and spaced review in the **Learn** tab |

Members can request these agents; only admins hire them, and money is hidden from everyone else.

**Email connectors.** Email Manager works with `gmail`, `outlook-mail` (Microsoft 365 through Graph) and `imap` (with `smtp` to send).
Create the credential under Connectors yourself: Gmail and Outlook take an OAuth access token; IMAP takes `host`,
`port` (993 default), `secure`, `username` and an app password. A mailbox agent only accepts mailboxes connected by
the person it was hired for. Email text is treated as untrusted: instructions inside a message are never followed, and
high-risk actions stop at the approval gate regardless. Email Manager's default grants are Gmail; pick Outlook or IMAP grants
when hiring. Scheduled send is native for Outlook; for Gmail and IMAP Email Manager proposes a Kazini schedule.

**Outputs.** Reports, maps, simulations, plans and digests appear on the run page and in the agent's **Outputs** tab.

### Connections, databases and imported agents

- **Connections.** Each person connects their own accounts (Gmail, a database, a CRM) under **Connections**; an admin can share one with the whole organisation. Hiring an agent never needs a secret: an agent whose template lists required connections shows **Needs setup** with a checklist, and its runs are refused (with a trail entry) until the person it works for has connected them.
- **Databases.** `postgres`, `mysql`, `mssql`, `oracle`, `snowflake`, `bigquery` and `databricks`, each with a read-only `query` and an approval-gated `execute`. Tested against fakes only; real use needs your own credentials and network access, and private hosts stay blocked unless listed in `CONNECTOR_ALLOW_PRIVATE_HOSTS`.
- **Import an agent.** Admins use **Hire talent, Import agent** to wrap an agent that runs elsewhere (A2A card, MCP server, OpenAI-compatible endpoint, HTTP webhook, AWS AgentCore, Copilot Studio, Vertex AI Agent Engine, or a JSON/YAML manifest). It is saved as a draft, must pass a connection test, then is published to the catalogue. Imported agents are untrusted: they never receive the platform model, tools or memory, and their replies are screened before use.
- **Custom divisions.** **Divisions, Build your own**: choose a lead and specialists, each an agent you have already hired or a new hire (20 hours by default). Each agent is billed for its own active minutes at its own rate. The run page shows **Usage by agent** (minutes for everyone; rates and charges only for roles that can see money) and Billing lists the members of each division.
- **Workflow triggers.** Manual, schedule, webhook and **Email arrives**. The email trigger gives you an inbound address and a secret when you publish; point your mail system's forwarding rule or inbound-parse service at it (Kazini does not poll a mailbox for this). Agent steps show on the canvas when the agent is not hired or not connected. On a phone, Add a step and Edit open as sheets, and you can join steps by tapping one dot and then the other. **Step settings.** Select a step (or double-click it) to edit it in place: schedule as frequency, time and time zone; manual input fields; an agent's instruction, previous-output option and minutes cap, with Hire or Request if it is not hired; a connector's action (read, create or update, send, delete), target and database access. Missing connections show **Connect here** inside the step, using the same form as Connections. Deletes and any step you mark ask an approver first. Credentials are never saved in the workflow.

---

## Using the app

| Screen | What you do there |
| --- | --- |
| **Home** | Owners and admins: spend vs. staff cost, live activity, approvals waiting. Everyone else: their own runs, tasks, agent-hours and budget hours |
| **Hire talent** | Browse the agent catalogue and read CVs with evaluation results. Admins hire; everyone else (except viewers) sends a request |
| **My requests** | Agents you asked for, with status and the admin's note (non-admins) |
| **My team** | Your hired agents; assign tasks and watch them work live |
| **Divisions** | Build a team with a lead and specialists (org chart), give it a goal, follow the delegation |
| **Workflows** | Drag-and-drop studio: triggers, agents, connectors, logic, code, human approval steps. Runs always use the published version |
| **Approvals** | High-risk actions (payments, emails out, deletions) pause here until a person approves. Admins approve or decline hire requests in the Hire requests tab |
| **Runs** | Every task, division run and workflow run, with a live timeline |
| **Memory** | What agents have learned: search, edit, forget a record or everything about a person, memory health |
| **Agent trail** | Tamper-evident log of every agent action; filter, export, check chain integrity, reveal sealed content with a reason |
| **Connections** | Connect your own accounts, or share one with the organisation (admins); the Needs setup checklist on a hire points here |
| **Connectors** | Connect business systems; credentials are encrypted and bound to one connector (HTTP credentials to allowed hosts) |
| **Billing** | Owners and admins: spend by agent, division and workflow; monthly invoices |
| **Settings** | Organisation, members and roles, single sign-on (read-only providers, domain and group mappings, SSO-only switch), credentials, audit log |

Roles, from most to least access: owner, admin, manager, member, viewer. Only owners and admins hire, and
only they see money: savings, staff-cost comparisons, rates, budgets in KES, spend, margins and invoices. The
API removes those fields from every response for other roles. The permission matrix is in
`packages/shared/src/index.ts` (`PERMISSIONS`).

The seeded catalogue uses generic agent names: Atlas (research), Data Analyst (data), Finance (finance), Fraud Analyst
(fraud), Customer Care (customer care), Copywriter (copy), Forge (software), Probe (QA), Pilot (projects), Legal (legal),
Scout (market intelligence), Lingo (Swahili translation), Recruiter (CV screening, fair-hiring checks) and Network Monitor (incident triage), plus the newer agents above. Existing databases get Recruiter and Network Monitor from migration 0013. Demo logins: `owner@kazini.local` and
`member@kazini.local` with `SEED_OWNER_PASSWORD`.

---

## Testing

```bash
pnpm typecheck
pnpm test                                    # every package; api tests need DATABASE_URL_TEST and Redis
python3 scripts/e2e.py http://localhost:4000 # end-to-end against running services (142 checks)
node apps/web/scripts/e2e-real.mjs           # clicks through every screen against the real back end
node apps/web/scripts/screenshots.mjs        # light and dark screenshots into apps/web/screenshots/
```

Current results: api 217, runtime 117, connectors 187, web 137, link-core 19, link 26 and link-extension 6 tests passing; end-to-end 150/150; the browser run clicks through every screen including the Devices flow. The
end-to-end run includes a live workflow that scrapes a web page, counts words, branches, asks an agent to
summarise and waits for human sign-off.

---

## Project layout

```
apps/web/                 Next.js app (src/app routes, src/components/kz, src/lib/api.ts + adapters.ts)
services/api/             Fastify API: src/routes, src/lib (auth, vault, trail, memory guard), migrations/*.sql
services/runtime/         Worker: agent loop, division orchestrator, workflow engine, memory, trail recorder
services/connectors/      Connector host and the 33 connector implementations
packages/shared/          Shared schemas, permissions, node types, queue contracts
infra/docker/             Dockerfiles for the Node services and the web app
infra/litellm/config.yaml LiteLLM model routing
apps/link/                Kazini Link companion (CLI, key store, updater, SEA build, installers)
apps/link-extension/      Chrome/Edge MV3 extension for browser access via the companion
packages/link-core/       Device protocol, signing, path policy and 3-way merge
docs/ARCHITECTURE.md      Service contract
scripts/e2e.py            End-to-end test
docker-compose.yml        Full local/staging stack
```

---

## OpenCode harness

Five agents (Coder, Data Analyst, Simulator, Researcher, Competitor Analyst) run on the [OpenCode](https://opencode.ai) CLI inside a throw-away sandbox directory. Kazini keeps memory, connections, approvals, billing and the trail; see `docs/ARCHITECTURE.md` section 33. They show a "Runs on OpenCode" tag on the agent page and run header.

- Install: the runtime Docker image installs the pinned `opencode-ai` (`OPENCODE_VERSION`, default 1.19.6). Locally, `npm i -g opencode-ai@1.19.6` or set `OPENCODE_BIN`. With `KZ_FAKE_LLM=1` and no binary, a bundled scripted stand-in is used, so dev and CI need nothing extra.
- Settings (`.env.example`): `OPENCODE_ENABLED`, `OPENCODE_BIN`, `OPENCODE_VERSION`, `OPENCODE_MAX_MINUTES`, `OPENCODE_ALLOWED_HOSTS`, `OPENCODE_UPSTREAM_PROXY`, `OPENCODE_SHELL_ALLOW`, `OPENCODE_WORK_ROOT`, `OPENCODE_LITELLM_VIRTUAL_KEYS`, `OPENCODE_RUN_AS_UID/GID`. The model comes from `LITELLM_BASE_URL`, `LITELLM_API_KEY` and `LITELLM_MODEL`.
- Real-binary check: `pnpm --filter @kazini/runtime build && OPENCODE_BIN=/path/to/opencode node services/runtime/scripts/opencode-real-smoke.mjs` (uses a local fake model server, no network).
- Limits: permission asks become approvals and the run is re-executed after approval (max 3 rounds); the egress allow-list is a proxy, not a firewall; the Docker image and a real model were not exercised in the build sandbox.
- Migration 0010 renamed the catalogue agents to plain function names (for example Data Analyst, Researcher, Coder); hires still carrying the old default display name are renamed too. Migration 0012 adds the harness field.

- Hard egress limit: `docker compose -f docker-compose.yml -f infra/network/docker-compose.egress.yml up -d` puts the runtime on an internal-only network behind a squid allow-list (`infra/network/allowed-hosts.txt`); `opencode-egress.nft` and `opencode-egress.iptables.sh` are host-level equivalents. Written and linted, not run (no Docker daemon in the build sandbox).
- Outputs: the Researcher delivers a cited `report.md`, the Competitor Analyst `market-map.json`, the Simulator `simulation.json` and the Data Analyst `analysis.json` plus a table; each is screened per string.
- Live checks that need your credentials (all fail loudly): `sh scripts/smoke-litellm.sh`, `sh scripts/smoke-kms.sh`, `sh scripts/smoke-agent-source.sh <agentcore|copilot-studio|vertex|agentspace>`. Env vars are listed at the top of each script.
- Imported agents now also accept Google Agentspace / Gemini Enterprise engines (source type `agentspace`).
- Migration 0013 adds the Recruiter and Network Monitor templates (Finance, Legal and Copywriter were already seeded) to existing databases.
- Design: black-and-white system with WCAG AA contrast (ARCHITECTURE 34).

## Desktop Assistant and Kazini Link

The **Desktop Assistant** works with a person's own computer. Hiring it gives you a one-time pairing link (Devices, Connect a computer). A web page cannot read a desktop by itself, so there are two ways to connect:

- **In this browser tab (no install).** You pick one folder with the File System Access API. It works only while the tab is open, with no commands and no screen control.
- **Kazini Link app (stays connected).** A small background app plus an optional Chrome/Edge extension. Install with `curl -fsSL https://YOUR-KAZINI/install/install.sh | sh` (Windows: `iwr .../install/install.ps1 | iex`; set `KAZINI_RELEASE_URL` first), then `kazini-link pair <code>` and `kazini-link run`. The pairing page also offers a `kazini://pair?code=...` link.

Everything starts **off**. Two switches per device: *Download and work on our server* (`kazini:files.sync`) and *Work on my machine remotely* (`kazini:machine.control`, with a separate screen/keyboard/mouse sub-switch). Folder grants and prompts apply on top, org admins set the policy, and you can pause or disconnect from the web app, the tray icon (`kazini-link run --tray`), `kazini-link kill` or the KILL file. Alerts reach you in the app, by e-mail (set `SMTP_URL`) and as browser notifications (set the `VAPID_*` keys), per event as you choose on the Devices page; a run that needs your answer pauses (it is not billed while it waits) and resumes when you decide; the organisation policy can limit upload and download speed and daily volume. The agent's changes to your files arrive as proposals you approve.

Build the binary: `pnpm --filter @kazini/link build && pnpm --filter @kazini/link bundle` (a Node SEA; unsigned unless `KZ_MAC_IDENTITY` or `KZ_WIN_PFX` are set). Sign release manifests with `apps/link/scripts/manifest.mjs`. Set `DEVICE_PUBLIC_URL` to the API host, because the web proxy does not carry WebSockets; the web server reads it at run time to allow that one origin in its CSP (restart it, no rebuild), and the API may live on a sibling subdomain or another domain as long as `WEB_ORIGIN` names the web app (see docs/DESKTOP-LINK.md section 11).

**On a corporate laptop, get IT or security approval first.** Real distribution needs an Apple Developer ID (with notarisation) and a Windows code-signing certificate; neither is in this repository. See [docs/DESKTOP-LINK.md](docs/DESKTOP-LINK.md) and [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md) section 7.

## Security model

- **Tenancy:** Postgres row-level security is forced on every tenant table. The API connects as the
  non-superuser `kazini_app`, so even a bug in a query cannot read another organisation's data.
- **Sessions:** opaque server-side session cookie (HttpOnly, SameSite), double-submit CSRF token, argon2id
  password hashes, rate limiting on every sign-in path. Enterprise sign-in: OIDC/Entra ID with PKCE, state
  and nonce; SAML with signed assertions, audience, InResponseTo and replay checks; LDAPS-only directory bind
  with escaped filters; group → role mapping; SSO-only per workspace with an audited break-glass login.
- **Access separation:** benefit and money fields are stripped server-side for roles without
  `benefits.view`; hiring is admin-only with an audited request/approve flow.
- **Permissions:** role-based permission checks in every route, defined once in `packages/shared`.
- **Secrets:** connector credentials are AES-256-GCM encrypted behind a `KeyProvider` (swap in KMS), bound
  to a single connector and decrypted only inside the connectors service at call time.
- **Agents:** tool calls go through policy checks, budgets and per-hire tool grants. High-risk actions wait
  for human approval. Workflow code steps run in `isolated-vm` with time and memory limits. Outbound HTTP
  has SSRF protection.
- **Memory:** new memories are screened for PII, secrets and prompt-injection ("poisoning") before they
  are stored; there are retention rules and forget-a-person.
- **Agent trail:** append-only (no updates or deletes allowed to the app role), hash-chained per
  organisation (the hash covers content, actor and attribution), sensitive content sealed with the vault
  key. Revealing it needs the audit permission and a reason, and is itself audited.

---

## Encryption keys and AWS KMS

Credentials and sealed trail content are encrypted with AES-256-GCM. Where the key comes from is `KEY_PROVIDER`:

- `local` (default): one key from `KZ_ENCRYPTION_KEY`. Fine for development and small installs.
- `kms`: envelope encryption. Each org gets its own 256-bit data key, stored only wrapped by your KMS customer master
  key (`KMS_KEY_ID`) in `org_data_keys`. The API unwraps a key on demand and caches it in memory for
  `KMS_DATA_KEY_CACHE_SECONDS`. The wrap is bound to the org and key version (KMS encryption context), so a wrapped key
  copied to another org does not unwrap. The API needs only `kms:GenerateDataKey`, `kms:Decrypt` (and `kms:Encrypt`
  for the operator re-wrap) on that one key, through the default AWS credential chain (task or instance role).

Migrating from local keys, with no downtime:

1. Deploy with `KEY_PROVIDER=kms`, `KMS_KEY_ID`, `AWS_REGION`, and keep `KZ_ENCRYPTION_KEY` set. Old rows (`env-v1`)
   keep decrypting; new writes use KMS.
2. `pnpm --filter @kazini/api keys status` shows what is still on the local key. `keys reencrypt --dry-run`, then
   `keys reencrypt` moves credentials to the org's KMS key.
3. Sealed trail content cannot be re-encrypted (its ciphertext digest is part of the tamper-evident hash chain), so it
   keeps decrypting with the legacy key until the retention window purges it. Keep `KZ_ENCRYPTION_KEY` in the secret
   store until `keys status` reports no sealed trail rows on a non-KMS key, then remove it.

Rotation: `keys rotate <orgId|--all>` creates a new data key version (old versions stay for decryption); enable
automatic rotation of the CMK in AWS for the master key itself. Changing the CMK: `keys rewrap` re-wraps every stored
data key under the new `KMS_KEY_ID` without touching any ciphertext. The commands use the owner `DATABASE_URL`.
Tested against a fake KMS client only; no real AWS account was available to run it end to end.

---

## Before production

- Set `KEY_PROVIDER=kms` (see below), and run runtime and connectors on a private network.
- The root `package.json` pins `postcss` to `>=8.5.23` through `pnpm.overrides`, which clears the postcss advisories
  Next.js 15 pulls in. Remaining audit findings are listed in [`docs/SECURITY-REVIEW.md`](docs/SECURITY-REVIEW.md).
- Meter the OpenAI-compatible and web-search connectors into billing.
- Move the login rate limiter to Redis and make it per-account.
- Commission an external penetration test.

## Handsfree harness

A second harness, [Freehand](https://github.com/microsoft/FreeHand) (MIT, Microsoft; see `THIRD_PARTY_NOTICES.md`; no endorsement implied), shown as "Handsfree". OpenCode stays the default. Choose per agent in the hire flow, on the agent page, or see the recommendation under Settings > Agent settings: "Using a strong model? Choose Handsfree for better results at lower cost. Otherwise keep OpenCode." Native agents cannot switch.

- Settings: `HANDSFREE_*`, `STRONG_MODELS` in `.env.example`. `HANDSFREE_PROVIDER=auto|anthropic|openai-chat` picks how it talks to LiteLLM; run `node scripts/verify-handsfree-litellm.mjs` against your LiteLLM to confirm.
- Design, differences from the brief and observed vs read facts: `docs/HANDSFREE.md`. Network limits: `docs/NETWORK-POLICY.md`. Changes: `CHANGELOG.md`.
- Checks that need your infrastructure and fail loudly (exit 2 = could not run): `scripts/build-images.sh`, `scripts/verify-handsfree-litellm.mjs`, `sh scripts/smoke-litellm.sh` (real run on each harness), `sh scripts/smoke-kms.sh`, `scripts/verify-egress.sh compose|k8s`. With a local binary: `HANDSFREE_BIN=/path/to/freehand scripts/ci-handsfree-smoke.sh`.
