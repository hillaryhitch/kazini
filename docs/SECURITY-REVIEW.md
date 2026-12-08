# Security review: external pen-test scope, checklist and internal findings

Status: an external penetration test has **not** been done and cannot be done from inside this repository. This document
is the brief to hand to a tester, plus what could be checked internally and what that found. Nothing here is a
certification. Date of the internal pass: 1 December 2026, against the code at the commit that adds this file.

## 1. Scope for the external test

In scope (deployed staging that mirrors production, with seed data and two or more orgs):

| Surface | Entry points |
| --- | --- |
| Web app | Next.js app (`apps/web`), session cookies, CSRF, the `/api` proxy |
| API | every `/v1/*` route (route table in `services/api/src/routes`), `/gateway/*` (LLM gateway), `/healthz`, `/readyz` |
| Internal APIs | `/internal/*` (runtime to api) and the connectors service (`services/connectors`); must be unreachable from outside |
| Auth | local login, invitations, OIDC / Entra, SAML ACS, LDAP login, break-glass owner login |
| Runtime | agent loop, workflow engine, `code.js` isolate, approvals, memory |
| Connectors | the HTTP/SQL/SMTP/IMAP/MCP connectors and the connector generator |
| Imports | webhook / MCP / AgentCore agent import adapters |
| Data | Postgres (RLS), Redis queues, the credentials vault and KMS key provider |

Out of scope: the LLM provider and LiteLLM itself, AWS account hardening, third-party SaaS the connectors call, social
engineering, physical, volumetric DoS.

Rules of engagement to agree with the tester: test orgs only; no production data; rate limits stay on; report credential
or tenant-boundary findings immediately.

## 2. Checklist for the tester (with what already exists)

Tick "Internal" where an automated check in this repo already covers it. A tick is not a pass of the external test.

### Authentication and sessions
- [ ] Password login: lockout/rate limit, user enumeration via timing or messages. Internal: login rate limit and failure audit (`security-sweep`, `auth` tests); argon2id hashing.
- [ ] Session cookie flags, rotation on login, idle timeout, logout invalidation, forged/tampered cookie. Internal: HttpOnly + SameSite asserted, forged cookies rejected.
- [ ] CSRF double-submit on every mutation. Internal: swept on every protected mutating route.
- [ ] Invitation tokens: single use, expiry, guessability.
- [ ] Break-glass owner login when `LOCAL_LOGIN_ENABLED=0` and `ssoOnly`.

### SSO (OIDC, Entra, SAML, LDAP)
- [ ] OIDC: state, nonce, PKCE, issuer and audience checks, redirect URI handling, token replay.
- [ ] SAML: signature wrapping (XSW), assertion replay, audience/recipient/NotOnOrAfter, unsigned assertions, XXE.
- [ ] LDAP: filter injection in bind/search, StartTLS/LDAPS enforcement, empty password bind.
- [ ] Role mapping: group claim spoofing, domain-to-org binding, JIT account takeover by email collision.
- Internal: `sso-unit` and `sso-flows` tests against mock IdPs only. Not exercised against real Entra/Okta/ADFS.

### RBAC
- [ ] Horizontal and vertical privilege escalation on every route; financial fields hidden from roles without `benefits.view`.
- Internal: role x route matrix swept over the live route table (5 roles); response stripping of financial keys is tested in `rbac`.

### Tenant isolation and RLS
- [ ] IDOR on every `:id` route with another org's ids; list endpoints; search, export and SSE.
- [ ] RLS bypass attempts: connection reuse and `app.org_id` leakage across pooled connections, SQL injection reaching `set_config`.
- [ ] Cross-tenant memory recall, vector search, trail export and artifact download.
- Internal: RLS enabled on every `org_id` table except `sessions`; app role is not superuser and lacks BYPASSRLS; per-table leak check; IDOR probes (section 4).

### SSRF
- [ ] Connectors HTTP client, webhook import, MCP URLs, agent import by URL, OIDC discovery, redirects, DNS rebinding, IPv6/IPv4-mapped, cloud metadata (169.254.169.254, fd00:ec2::254).
- Internal: `connectors/test/ssrf.test.ts` (private ranges, embedded IPv4, redirect re-checks, connect-time pinning, credentials stripped on cross-origin redirect).

### Sandbox escape
- [ ] `code.js` node: prototype pollution, host object leaks, resource exhaustion, timing, `Function` constructor, async escapes. Isolate is `isolated-vm` (64 MB, 1 to 10 s).
- [ ] OpenCode harness working directory and process (see ARCHITECTURE section on the OpenCode harness): path traversal, symlinks, env leakage, egress.
- Internal: `runtime/test/workflow.test.ts` (no process/require/fetch); isolate is rebuilt per call.

### Gateway keys
- [ ] Key format, hashing at rest, brute force, IP allow-list bypass (X-Forwarded-For handling with `TRUST_PROXY`), budget bypass, model allow-list, revocation latency, cross-hire use.
- Internal: `gateway` tests (budget, IP policy, revoke, rotate); only a hash of the key is stored.

### Prompt injection
- [ ] Indirect injection through fetched pages, emails, files, MCP results, imported agent output: tool misuse, exfiltration, approval bypass, memory poisoning.
- Internal: memory guard (PII/secret/poisoning screening, dedupe), approvals on destructive actions, tool grants per hire; injection tests in runtime. No guarantee against a determined model-level attack.

### Import adapters
- [ ] Webhook/MCP/AgentCore manifests: hostile manifests, oversized responses, secrets stay bound to the source host, imported agents treated as untrusted.

### File upload and artifacts
- The API has no multipart upload route. Inputs are JSON; run artifacts are written by the runtime through `/internal` and served back as downloads.
- [ ] Artifact name/content-type handling, path traversal in names, stored XSS on download, size limits, cross-tenant download.

### Rate limits and abuse
- [ ] Global and per-route limits, login/SSO limits, body-size limits (1 MB default; larger only on `/internal`), SSE connection limits, queue flooding via webhooks (`/v1/hooks/:token`).
- Internal: login limit and 413 on oversize bodies swept.

### Secrets and crypto
- [ ] Credentials vault (AES-256-GCM, AAD binding to org + credential), KMS envelope keys, key rotation, log redaction, error messages.
- Internal: `credentials-audit` and `kms-keys` tests; trail hash chain verification.

## 3. Internal checks run (this pass)

| Check | How | Result |
| --- | --- | --- |
| Dependency audit | `pnpm audit` (before and after the postcss override) | see section 5 |
| Route table audit | `services/api/test/security-sweep.test.ts` | the public route list is exactly the reviewed list; every protected route has a permission; no protected mutation disables CSRF |
| Authentication sweep | same | every protected `/v1` route returns 401 without a session; every `/internal` route returns 401/403 without or with a wrong token; forged session cookies rejected |
| RBAC matrix | same | all 5 roles x all protected routes (about 450 requests): 403 exactly where the role lacks the permission |
| CSRF sweep | same | every protected mutating route rejects a missing CSRF header |
| RLS sweep | same | RLS on every `org_id` table except `sessions`; for each such table the app role sees no rows of another org, and none without an org context |
| IDOR probes | same | org B against org A's hire, workflow, credential, member, gateway key, template, run: all 403/404 with no secret in the body |
| Abuse probes | same | login rate limit, 413 on oversize body, cookie flags, CORS not reflected, security headers |

Run it with `pnpm --filter @kazini/api test -- security-sweep`. Because it walks the live route table (`app.routeTable`),
new routes are covered automatically; a new public route fails the test until it is reviewed.

## 4. Findings

Honest list, newest information first. "Fixed" means fixed in the same commit as the sweep.

| # | Severity | Finding | Status |
| --- | --- | --- | --- |
| F1 | Low (availability, authenticated) | `PATCH /v1/workflows/:id` and `PATCH /v1/orgs/current` with an empty JSON body ended in an unhandled error (HTTP 500) because the update had no columns. Found by the sweep. | Fixed: both return 400 "Nothing to update"; covered by the sweep (no 5xx on empty input) |
| F2 | High per audit (denial of service) | `zod` < 4.6.6 (`packages/shared`): memory exhaustion validating oversized constrained collections. It is on the runtime path (request validation). | **Fixed.** `zod` is `^4.6.7` in every package. Migration notes: `z.record` takes key and value schemas; Zod 4 applies `.default()` inside `.partial()`, so the agent-import PATCH body uses a default-free shape (a test caught a PATCH that reset the connection test). All suites pass |
| F3 | Critical/High/Moderate per audit, dev tooling only | `apps/web` dev dependencies: `vitest ^2.1.8` (with `@vitest/mocker`, `tinypool`) and `vite` via `@vitejs/plugin-react` (esbuild, launch-editor). Advisories need the Vitest UI/dev server or Windows paths. They are not in the production image (web is built with `next build`). | **Fixed.** `vitest ^4.1.12` in all packages and `vite ^7.3.8` (root override plus root devDependency so peers resolve to it) |
| F4 | Info | `GET /v1/hires/:id/artifacts` and `GET /v1/workflows/:id/runs` return 200 with an empty list for an id that is not yours (same as for a random id). No data leaks, but it is inconsistent with the other `:id` routes (404). | Open, cosmetic |
| F5 | Info | Login with an `orgId` the user is not a member of does not fail; the session starts in the user's own org. No access is gained. | Accepted |
| F6 | Info | `sessions` is the only `org_id` table without RLS (sessions are resolved by token hash before the org is known). Access is by hashed token only. | Accepted, test pins it |
| F7 | Medium (operational) | Sealed agent-trail content written before a move to KMS keeps the legacy key (its ciphertext digest is part of the hash chain), so `KZ_ENCRYPTION_KEY` must stay in the secret store until retention purges those rows. | Documented in the README (Encryption keys and AWS KMS) |

Resolved earlier in the project and kept as regression tests (`security-review.test.ts`): credential-to-connector
binding, memory guard obfuscation bypasses.

## 5. Dependency audit

After the approved root override `pnpm.overrides.postcss >= 8.5.23`, every postcss advisory is gone.

Before the dependency upgrades: `pnpm audit` reported 1 low, 13 moderate, 2 high, 3 critical, all in:

- `zod` (high, production path): F2.
- `vite` / `esbuild` / launch-editor (via `apps/web>@vitejs/plugin-react`), `vitest`, `@vitest/mocker`, `tinypool` (via `apps/web>vitest`): dev tooling, F3.

After upgrading zod, vitest and vite: `pnpm audit` reports no known vulnerabilities. The AWS SDK added for KMS (`@aws-sdk/client-kms`) has no advisories.

## 6. Not verified

- No external penetration test; no authenticated scanning with a DAST tool; no fuzzing of the connector framework.
- SSO was tested against in-process mock IdPs only, never real Entra, Okta, ADFS or an LDAP server.
- KMS was tested against a fake KMS client; never against AWS.
- No load or abuse testing beyond the unit-level probes above; no review of the production network, TLS termination, WAF, or IAM policies.
- The sweep sends empty or minimal bodies. It proves authorisation and error handling at the route edge, not every business rule behind it.

## 7. Desktop Link (Kazini Link companion and Desktop Assistant)

Design, protocol and threat model: [docs/DESKTOP-LINK.md](DESKTOP-LINK.md). This section is the review summary.

**What the companion can do.** Inside folders the owner granted, and only while the matching permission switch is on and the device is not paused: list, read, search, create, edit and move files; delete with a native confirmation; run commands from an allow-list (others need a native confirmation); relay requests to the browser extension (tabs, page text, form fill, downloads); capture the screen and drive keyboard and mouse only with the separate screen switch on and a native confirmation each time; upload a file to the Kazini workspace only after an egress prompt.

**What it cannot do.** Act with both permissions off, after a revoke, or while paused. Touch anything on the built-in deny-list (`~/.ssh`, keychains and password stores, browser profile directories, cloud credential files, `.env` files) even inside a granted folder. Follow a symlink or `..` out of a grant (paths are resolved with realpath and re-checked). Accept a command that is unsigned, expired, replayed, for another device, or issued under stale grants. Open any inbound port: the only network use is an outbound wss to the Kazini API, plus a Unix socket (named pipe on Windows, mode 0600, token-protected) to the extension's native-messaging host. Hold passwords: the agent never receives credentials, and the extension never reads or fills password, file or card fields. Run elevated, or update itself to an unsigned build.

**Controls.** Per-device Ed25519 keypair (private key in the macOS Keychain, Secret Service or Windows DPAPI; 0600 file only as a labelled fallback). Pairing code: 10 characters, SHA-256 hashed at rest, 15 minutes, single use, rate limited; only the logged-in owner can create one. Signed commands carry a nonce, an expiry (60 s) and a monotonic grant version; results are signed by the device. Three independent layers decide each file operation: permission switches, folder grants (read, write and delete are separate), and prompts (first folder access, delete, overwrite, off-allow-list command, screen, keyboard, egress). Delete, command, screen and keyboard prompts can only be approved in the native dialog on the machine, not from the web. Org policy can disable either permission, restrict folders, require approval for every write, and set retention and size limits. Admins see devices and can revoke; they never see file contents. Everything is written to the agent trail (file contents and screenshots sealed with the org key), metered to the hire and counted against its budget. Server copies are AES-GCM encrypted under the org key, screened for secrets (refused if found), size and count limited, and deleted by an hourly job when retention ends. Anything read from the machine reaches the model wrapped as untrusted content with injection signals flagged; it cannot grant permissions or approve prompts. Changes come back as proposals; a file changed on the machine since the proposal is never overwritten (3-way merge for text, otherwise both copies are kept). Release manifests are Ed25519-signed, never downgrade, honour a version pin, and artifacts are checked by SHA-256. Optional TLS certificate pinning.

**Tests.** `services/api/test/devices.test.ts` runs the real companion over a real WebSocket against the API: pairing, off-by-default, folder prompts, deny-list, path traversal and symlink escape, signed-command replay and tampering, revocation and kill, offline queue with merge and keep-both, quotas, retention, secrets screening, prompt injection from a file, notification hook. `packages/link-core`, `apps/link`, `apps/link-extension` and `apps/web` have unit tests (Tier 0 browser device included). `scripts/e2e.py` pairs a device simulator and drives a Desktop Assistant hire end to end.

**Not verified here.** Real macOS and Windows: native dialogs (osascript, PowerShell), Keychain and DPAPI, kazini:// handlers, signing and notarisation, the installers on those systems (install.sh was run against a signed local manifest on Linux only; install.ps1 was not run). A real Chrome or Edge loading the extension, native-messaging registration, and store publishing. The tray / menu-bar kill switch (`kazini-link run --tray`): its menu logic and the helper protocol are tested, but the per-OS helper scripts (macOS JXA, Windows PowerShell, Linux python3 GTK/AppIndicator) were never run on a real desktop; only the Linux script's "not available" fallback and a syntax check were run. A real SMTP provider and a real push service (a fake SMTP server and a local https push service stood in). The web-push service worker in a real browser. No external penetration test of the companion. Corporate laptops: **IT and security approval is required before installing**, and real distribution needs an Apple Developer ID certificate with notarisation and a Windows code-signing certificate; the build script only signs when those exist in the environment.

**Closed since the first release.** Built-in e-mail and web push alerts with per-person preferences and rate limits; run-finished, failed and needs-input alerts; runs pause on a pending permission question (no retries, no billing) and resume or end cleanly; per-device and per-organisation transfer limits and daily quotas; a tray kill switch; the web app's CSP is set at run time from `DEVICE_PUBLIC_URL`, and the API can sit on another (sub)domain.

**Remaining limits.** Speed limits and alert rate limits are counted in memory per API instance, so several instances multiply them (daily quotas are in the database and exact). Transfer limits cover sync upload and write-back apply only. The API host must still be reachable by the browser and the companion directly, with WebSocket upgrades passed (the web app's `/api` proxy does not carry them), and must list the web origin in `WEB_ORIGIN`. Push endpoints are checked (https, public host in production) but the push service itself is trusted to deliver.

## 8. Handsfree harness decisions

Recorded decisions for the second harness (details in docs/HANDSFREE.md and docs/NETWORK-POLICY.md):

- `transcript.json` is editable inside the run: the model can alter Freehand's own session files. Accepted, because the session directory is deleted after the run and the audit record is the call trace Kazini exports from the journal after the process exits, not the file the model can touch.
- Fallback compaction is on (`HANDSFREE_COMPACTION_TOKENS`), so long runs do not die at the context limit.
- Long-term memory only through the guard: the model reaches `remember` and `recall` only via `freehand mcp call kazini`, which hits the same memory guard (PII, secrets, poisoning, dedupe). Freehand's own memory and AGENTS.md persistence are not used; its home is deleted per run.
- Everything goes through bash, including MCP. The pre_bash policy is a heuristic (heredoc bodies are treated as data; hostless network commands ask for the exact command). It is not the boundary; the container network policy is.
- No `max_turns` or cost cap for `-p`: Kazini enforces turns, wall clock and a per-run virtual key budget itself. Without a virtual key (HANDSFREE_LITELLM_VIRTUAL_KEYS=0) there is no hard money cap.
- Freehand is alpha (0.1.x) and pinned to a commit. Upgrading needs a new smoke run.
- Dependency audit re-run for this change: `pnpm audit --prod` and `pnpm audit` both reported "No known vulnerabilities found". The Python package is installed from a pinned commit and is not covered by `pnpm audit`.
- Not verified: any run against a real model, the Docker image build, squid/compose/nft/k8s enforcement, real AWS KMS, whether LiteLLM serves Messages for claude-sonnet-5-5.

