# @kazini/api

Fastify 5 API and system of record for Kazini (ARCHITECTURE.md §2–§9, §14). It is the only service with database access.

## Run

```bash
pnpm install                              # from repo root
pnpm --filter @kazini/api db:migrate      # applies migrations/*.sql with the OWNER connection (DATABASE_URL)
pnpm --filter @kazini/api db:seed         # idempotent demo data
pnpm --filter @kazini/api dev             # tsx watch, :4000 (PORT)
pnpm --filter @kazini/api test            # vitest against DATABASE_URL_TEST (schema is dropped/recreated)
pnpm --filter @kazini/api typecheck | build | start
```

Demo logins: `owner@kazini.local` (owner of Kazini Demo Co and Acme Retail Ltd, platform admin) and `member@kazini.local` (member of Demo Co). Both use `SEED_OWNER_PASSWORD`.

Requires Postgres 16 with `vector` (pgvector ≥ 0.6) and `pg_trgm`, plus Redis.

## Database roles and RLS

- **Owner / migration role**: `DATABASE_URL`. Runs migrations and the seed. It must be a superuser or have BYPASSRLS, because it owns the `SECURITY DEFINER` helper functions.
- **App role `kazini_app`**: created by migration 0001 as `LOGIN NOSUPERUSER NOBYPASSRLS`. The server connects as this role, using `DATABASE_APP_URL` if it is set. Otherwise it uses `DATABASE_URL` with the user swapped to `KZ_APP_DB_USER` (default `kazini_app`) and the password set to `KZ_APP_DB_PASSWORD`. If `KZ_APP_DB_PASSWORD` is set when `db:migrate` runs, the migration runner applies it with `ALTER ROLE`. Set it in production; local dev uses trust auth.
- Every tenant table has `ENABLE` + `FORCE ROW LEVEL SECURITY` with policies on `kz_current_org()` (`current_setting('app.org_id', true)::uuid`).
  - Catalog tables (`agent_templates`, `division_templates`): global rows (`org_id IS NULL`) are readable by every tenant, and writes are allowed only to the tenant's own rows.
  - `orgs` uses `id = current org`.
  - `audit_logs`: the app role has only `SELECT, INSERT` (append-only). Inserts must be for the current org or org-less (for example, failed logins).
- `withOrg(orgId, fn)` (src/db/client.ts) runs `fn` in a transaction after `select set_config('app.org_id', $1, true)`. Every tenant query goes through it, and the code also filters by `org_id`.
- Non-tenant tables: `users`, `sessions` (user-scoped), `idempotency_keys` (internal only), `memory_purge_log` (counts only).
- A few lookups must happen before the tenant is known. These use narrow `SECURITY DEFINER` functions that return the minimum columns: `kz_user_orgs`, `kz_invitation_by_token`, `kz_pending_invitations_for_email`, `kz_webhook_by_path`, `kz_resource_org` (internal routing by run/task/approval id), `kz_scheduled_workflows`, `kz_memory_purge`.

## Security decisions

- **Sessions**: a 32-byte random token in the `kz_session` cookie (HttpOnly, SameSite=Lax, Secure in production). Only its SHA-256 is stored. Idle expiry is 12h and absolute expiry is 7d. The session rotates on login (the previous cookie's session is deleted). Unknown emails still run one argon2id verify, so response timing does not reveal which emails exist.
- **CSRF**: double-submit with `kz_csrf` cookie == `x-kz-csrf` header, and the header's SHA-256 must also equal the session's stored `csrf_hash`, which binds the token to the session. Every non-GET `/v1` request is checked except `/v1/auth/login`, `/v1/auth/accept-invitation` (unauthenticated) and `/v1/hooks/*`.
- **Rate limits**: 600/min globally, keyed per session or else per IP. Login: 5/min per IP+email (`LOGIN_RATE_LIMIT_MAX`). Webhooks: 60/min per token+IP. Invitation acceptance: 10/min. Connector generation: 10/min.
- **RBAC**: every `/v1` route declares `config.permission` (a shared `PERMISSIONS` key, or `authenticated`). If a route has no permission, or a mutating route has no audit `action` id, the app refuses to boot. Further rules:
  - Only owners/admins can toggle `autoApprove`.
  - You cannot invite someone, or grant a role, above your own role.
  - The last owner cannot be demoted or removed.
- **Platform admins** create orgs but are not given access to them. The named owner is added directly, or invited if they have no account yet.
- **OIDC** (openid-client v6, PKCE + state + nonce in a signed 10-minute cookie) is active only when `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_REDIRECT_URI` are set; otherwise its routes return 404. A user is auto-provisioned only if they have a pending invitation, and only with a verified email.
- **Vault**: AES-256-GCM behind the `KeyProvider` interface (`EnvKeyProvider`, key id persisted for rotation). The AAD binds each ciphertext to `org:credential`. The public API returns only `maskedHint` (`••••` + last 4 characters of the longest secret, only if it is ≥12 characters long). `/internal/credentials/:id?orgId=` decrypts and writes a `credentials.decrypt` audit row.
- **Internal API**: header `x-kz-internal-token`, compared in constant time. The tenant is resolved server-side from the resource id, and a claimed `orgId` must match it.
- **Logging**: pino with redaction of cookies, authorization, internal/CSRF/webhook headers, set-cookie, and `*.password|token|secret|data|ciphertext|apiKey`.
- **Audit**: an `onResponse` hook writes a row for every successful mutating `/v1` request (action = route id, target, ip, actor, request id). Request bodies are never logged.

## Behaviour notes and deviations from the contract

- **Additions**:
  - `POST /v1/auth/accept-invitation` {token, name?, password?}. Existing accounts must prove ownership with their password or an active session.
  - `POST /v1/billing/invoices/generate` {month: "YYYY-MM"} (org.manage).
  - `GET /internal/runs/:id`.
- **Extra columns**:
  - `hires.hourly_rate_kes` (price locked at hire time; used for charging) and `hires.division_id`.
  - `runs.parent_run_id`, `workflow_version`, `event_seq`, `memory_seq`, `triggered_by`.
  - `agent_templates.slug`, `division_templates.slug`/`showcase`, `credentials.key_id`, `invitations.invited_by`.
  - `memory_records.metadata` (redaction counts, merge info) and `deleted_at`.
  - `memberships.id`, `tasks`/`webhook_triggers` ids.
- **Usage charging**: usage without a `hireId` is charged at token cost in KES × (1 + markup). `budgetRemainingKes` is `1e12` when there is no hire and no division. When `divisionId` is omitted it is inferred from the hire.
- **Human-equivalent cost**: hours = agent active hours × `HUMAN_EFFORT_MULTIPLIER` (default 6); cost = those hours × `HUMAN_HOURLY_RATE_KES` (default 1500). `hoursSaved` = human hours − agent hours.
- **Workflows**:
  - A workflow must be published before it can be run (409 `workflow_not_published`). Runs use the latest published version.
  - Publish requires exactly one trigger, a DAG (loop-back edges into `logic.loop` are allowed), every node reachable from the trigger, the required node config, and hire/division/credential references that belong to the org.
  - `DELETE /v1/workflows/:id` hard-deletes the definition, its versions and webhook. Runs and usage are kept for billing.
- **Webhooks**: authenticated with the `x-kz-webhook-secret` header (the SHA-256 is stored). The secret is returned once, at first publish or with `rotateWebhookSecret: true`. HMAC signatures are not supported because only the hash is stored. The job input is `{body, query, headers}`, where headers come from an allow-list (no auth/cookie headers).
- **Schedules**: the in-process scheduler (every api replica, deduplicated per slot with Redis `SET NX`) fires `trigger.schedule` workflows. They use `config.cron` (+ `config.timezone`, default Africa/Nairobi) or `config.intervalMinutes`. The same scheduler runs the hourly memory and idempotency-key purge.
- **Queues**: jobs use `attempts: 3`, exponential backoff and `jobId = runId`. Resumes use `runId:resume:<n>` (BullMQ accepts `:` only in this 3-part form). If Redis is down at enqueue time, the run is marked failed and the caller gets 503 `queue_unavailable`.
- **Approval decisions**: an event `approval_resolved` is added and the run goes `waiting_approval -> queued`. The approval's run is re-enqueued with `resume: true` on the queue for its kind (agent / division / workflow). For a division member, that means the member's agent run. Pseudo-actions such as `kazini/ask_human` and `workflow/human.approval` are accepted as-is, and the human's answer is in `comment`.
- **Run status**: a run in a terminal status never changes status again. `PATCH /internal/runs/:id` returns the current run so the runtime can detect a cancellation.
- **Idempotency**: requests with `x-kz-idempotency-key` are deduplicated for 24h on these `/internal` routes: POST usage, runs, tasks, approvals, memory/records, memory/events, runs/:id/events, and PATCH runs/:id and tasks/:id. A replayed response has the `x-kz-idempotent-replay: true` header.
- **Memory**:
  - Credentials → reject. Card numbers (Luhn), bank accounts, Kenyan ID and KRA PIN → redact. Emails and phones → redact unless `allowPersonalData`. Instruction-like text → reject.
  - Unverified memories are capped at importance 0.6 and cannot supersede verified ones.
  - Cosine ≥ `MEMORY_DEDUPE_THRESHOLD` (0.92) and not contradictory → merge.
  - Cosine ≥ `MEMORY_SUPERSEDE_THRESHOLD` (0.75, an added env) and contradictory (number/date/month/negation heuristic) → insert the new record and mark the old one superseded.
  - When content is redacted, the embedding is recomputed from the redacted text.
  - Short-term transcripts keep everything except credentials, which are masked.
  - Session hits in search are scored `0.85·keyword + 0.125`.
  - In public search, personal `user/*` namespaces are visible only to that user or to owners/admins. An admin reading someone else's personal memories writes a `memory.read_personal` audit row.
  - Fake embeddings (`fakeEmbedding`) are used unless `LITELLM_BASE_URL` is set and `KZ_FAKE_LLM` is off. Do not mix the two modes in one database.

## Agent trail (§15)

- Table `agent_trail` (migration 0005): RLS + FORCE, the app role has INSERT/SELECT only. Inserts take `pg_advisory_xact_lock(7215, hashtext(org_id))`, so `seq` is gap-free per org.
- Hash chain: `hash = sha256(prev_hash || canonicalJson({seq, run_id, kind, summary, data, sealed_digest, created_at}))`. `canonicalJson` sorts keys. `sealed_digest` is the sha256 hex of the ciphertext, or null. The genesis `prev_hash` is 64 zeros. `src/lib/trail.ts` holds the insert and verify code, which share these functions.
- `sensitive` is sealed with the vault: AES-256-GCM with AAD `"<org_id>|<id>"`, stored as bytea `sealed/iv/tag` + `key_id`.
- Screening before storage:
  - Credential-like keys (`password`, `token`, `apiKey`, `authorization`, `*secret`, `credential(s)`…) become `[REDACTED]` in both `data` and `sensitive`. `credentialId` and token counts are kept.
  - Secret-looking values are masked with the memory-guard helpers.
  - `summary` and free-text `data` fields are also PII-redacted.
- Entries are attributed from the run's chain: `root_run_id`, plus `hire_id`, `division_id` and `workflow_id` (a division run is attributed to its lead hire). A `runId` filter matches `run_id` or `root_run_id`, so a run's trail includes its child runs.
- Entries written by the api: `approval.decided` and `ask.answered` (actor human), `run.finished` on cancel (human), and `policy.denied` for `budget_exhausted` (the usage call that crosses zero, or a refused child run), `credential_mismatch` and `memory_rejected`.
- Retention: `settings.trail.retentionDays` (1–3650, default 365), validated by `PATCH /v1/orgs/current`. The hourly purge calls `kz_trail_purge_prefix()` (SECURITY DEFINER; current org only; only entries past retention). It removes the expired prefix and appends a `trail.purged` checkpoint `{purgedThroughSeq, lastPurgedHash, purgedCount}`. Verify starts from that anchor.
- Seed: `db:seed` backfills realistic entries for every existing run of an org whose trail is empty (`src/db/seed-trail.ts`).

## Routes

Public `/v1` (cookie session):
- **Auth & orgs**: `auth/login|logout|me|switch-org|accept-invitation|oidc/start|oidc/callback`, `orgs`, `orgs/current`, `members`, `invitations`, `members/:userId`.
- **Catalog & hires**: `catalog/agents[/:id]`, `catalog/divisions`, `hires[/:id][/release|/tasks]`.
- **Divisions**: `divisions[/:id][/run|/disband]`.
- **Tasks, runs & approvals**: `tasks`, `runs[/:id][/stream|/cancel]`, `approvals[/:id/decide]`.
- **Workflows**: `workflows[/:id][/publish|/run|/runs]`, `hooks/:pathToken`.
- **Connectors & credentials**: `connectors[/:key]`, `connectors/generate`, `credentials[/:id]`.
- **Billing & insights**: `billing/summary|invoices|invoices/generate`, `audit`, `dashboard`.
- **Memory**: `memory`, `memory/:id`, `memory/health`, `memory/policy`, `memory/forget-user`.
- **Agent trail**: `trail` (read), `trail/:id?reveal=1&reason=` (reveal needs audit.view; audited as `trail.reveal`), `trail/export?format=jsonl|csv&reveal=1&reason=` (audit.view; streamed; audited as `trail.export`), `trail/verify` (audit.view).

Internal `/internal` (service token):
- `runs/:id`, `runs/:id/context`, `runs/:id/events`, `runs`
- `usage`
- `tasks[/:id]`
- `approvals[/:id]`
- `credentials/:id`
- `memory/events`, `memory/search`, `memory/records`
- `trail` (batch ≤500, idempotent) → `{written, firstSeq, lastSeq}`

Health: `/healthz`, `/readyz` (DB + Redis).

Pagination: `?limit` (1–100, default 25) and `?cursor`. Responses are `{ items: [...], nextCursor: string|null }`, ordered by `created_at desc, id desc`. Errors are `{ error: { code, message, details? } }`.
