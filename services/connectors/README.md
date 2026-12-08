# @kazini/connectors

Connector service (port 4200, ARCHITECTURE §10): catalog, `POST /execute`, MCP client, and an OpenAPI-to-connector generator. It never stores secrets: the caller passes credentials on each call.

Scripts: `pnpm dev | build | start | test | typecheck` (dev and start load `../../.env` if it exists).

## Routes (every route except `/healthz` needs `x-kz-internal-token`, compared in constant time)
| Route | Response |
|---|---|
| `GET /healthz` | `{ok, service, connectors, actions}` |
| `GET /connectors` | `CatalogEntry[]`, sorted by key |
| `GET /connectors/:key` | `CatalogEntry`, or 404 `{error:{code,message}}` |
| `POST /execute` | shared `ExecuteRequest` -> `{ok, output?, error?, code?, risk?, durationMs?}` |
| `POST /mcp/list-tools` `{serverUrl, headers?, timeoutMs?}` | `{ok, output:{tools:[{name,description,inputSchema,annotations,risk}]}}` |
| `POST /mcp/call` `{serverUrl, headers?, tool, args, timeoutMs?}` | `{ok, output:{content, structuredContent?, isError}}` |
| `POST /generate` `{name, openapiSpec | openapiUrl}` | a `ConnectorManifest` plus an extra `generator: {warnings, truncated, totalOperations, actionCount, llmPolished}` key |

`/execute` returns HTTP 200 for every action result (`ok:false` on failure) and 400 only when the request itself is malformed. `code` is one of: `invalid_request, invalid_input, not_found, credential_missing, credential_mismatch, blocked, timeout, rate_limited, upstream_error, response_too_large, not_configured, unsupported, internal`.

CatalogEntry = `{key, name, category, icon, iconType: "simple-icons"|"emoji", description, builtin, auth:{type, fields:[{key,label,secret,optional?}], accepts?, optional?}, actions:[{key,name,description,risk,inputSchema,outputSchema?}]}`. If `iconType` is `simple-icons`, `icon` is a slug (e.g. `https://cdn.simpleicons.org/<slug>`); otherwise it is an emoji.

## Built-in connectors (46)
http, webhook-response, slack, microsoft-teams, outlook-mail, gmail, google-sheets, google-drive, notion, jira, github, salesforce, hubspot, airtable, postgres, mysql, mssql, oracle, snowflake, bigquery, databricks, openai-compatible (LiteLLM), whatsapp-cloud-api, twilio-sms, africas-talking-sms, mpesa-daraja, stripe, sendgrid, smtp, s3, rss, web-scrape, web-search, pdf-extract, csv-parse, json-transform, date-time, crypto-hash. Actions that send, post, pay, write or delete are `risk: "high"`.

Credential field names: bearer -> `token`, oauth2 -> `accessToken`, api_key -> `apiKey`, basic -> `username`/`password`, custom -> as listed in each connector's `auth.fields`. The credential type must match `auth.type` (or `auth.accepts`). oauth2 connectors also accept bearer.

## Adding a connector
Create `src/connectors/<key>.ts` with `defineConnector({key, name, category, icon, description, auth, actions: {k: action(meta, run)}})`, then add it to `src/connectors/index.ts`. Use only `ctx.http` (or `ctx.net.resolveSafe` for raw sockets). Throw `ConnectorError` for messages that are safe to show the caller. Add a MockAgent test using `test/helpers.ts`.

## Security notes
- SSRF: every outbound destination is resolved first. Private, loopback, link-local, CGNAT, reserved and multicast addresses (v4 and v6, including addresses embedded in v6) are blocked unless the host or CIDR is listed in `CONNECTOR_ALLOW_PRIVATE_HOSTS` (comma-separated; `*.suffix` and CIDR allowed). Cloud metadata endpoints are always blocked. Sockets connect to the address that was checked (custom `lookup`, which closes the DNS-rebinding gap). Redirects (max 5) are re-checked and auth headers are dropped when a redirect changes origin. The MCP client refuses redirects. Databases, SMTP and S3 use the same policy (S3 goes through the safe client via a Smithy handler). The LiteLLM host is trusted automatically.
- Limits: 30s HTTP timeout, 5MB response cap, 2MB output cap, 120s action deadline. Retries with backoff (honouring Retry-After) apply only to idempotent requests; payments are never retried.
- Credential values are scrubbed from errors and outputs (fields marked non-secret, such as URLs and usernames, are kept). Logs redact sensitive keys and never include headers or bodies.
- SQL connectors accept a single statement checked against a whitelist and run inside a READ ONLY transaction with a statement timeout and a row limit. Operators should still use a read-only DB role.
- JSONata runs with time and depth limits; no `eval` anywhere. Scraped, searched, feed and PDF content is marked `untrusted: true` and carries a `source` URL.
- Generator: the OpenAPI-to-manifest mapping is deterministic. The optional LiteLLM pass (skipped when `KZ_FAKE_LLM=1` or `LITELLM_BASE_URL` is unset) can only change names and descriptions. Output is capped at 150 actions and validated with the shared `ConnectorManifest`.

Env: `PORT, HOST, KZ_INTERNAL_TOKEN, CONNECTOR_ALLOW_PRIVATE_HOSTS, CONNECTOR_HTTP_TIMEOUT_MS, CONNECTOR_MAX_RESPONSE_BYTES, CONNECTOR_ACTION_TIMEOUT_MS, CONNECTOR_MAX_OUTPUT_BYTES, CONNECTOR_HTTP_RETRIES, MPESA_ENV, WEB_SEARCH_API_KEY, WEB_SEARCH_PROVIDER (brave|tavily), LITELLM_BASE_URL, LITELLM_API_KEY, LITELLM_MODEL, KZ_FAKE_LLM, LOG_LEVEL`.

## Database connectors
postgres, mysql, mssql (tedious), oracle (oracledb, pure-JavaScript thin mode, no Oracle client needed), snowflake (SQL API), bigquery (REST) and databricks (SQL Statement Execution API). All use category `database`.

- `query` (risk low) is read-only: one SELECT/WITH/VALUES/SHOW/EXPLAIN statement per call, checked by a dialect-aware guard (comments and literals masked, forbidden keywords and functions, no `INTO`, no row locks, no multiple statements), then run in a read-only transaction where the engine has one (Postgres, MySQL, Oracle), a read-intent connection (SQL Server) or a read-only OAuth scope (BigQuery). Hard caps: 1000 rows and 30 s, whatever the caller asks for. Use a read-only role as well.
- `execute` (risk high, so an admin approves each run) takes ONE INSERT, UPDATE or DELETE (UPDATE and DELETE must have a WHERE clause; no DDL, grants or multi-statement) and runs it in a transaction that commits on success and rolls back on error.
- Credentials: stored in the vault. The connection target comes from the credential only; an optional `allowedHosts` field pins which hosts it may connect to, and every host is resolved through the SSRF policy and connected by validated IP (private addresses need `CONNECTOR_ALLOW_PRIVATE_HOSTS`). BigQuery always signs for Google's fixed token endpoint and ignores `token_uri` inside a key file.
- Oracle with TLS (tcps) connects to the pinned IP, so set `serverCertDn` to verify the server certificate subject.

## Imported-agent connectors
`agent-a2a`, `agent-mcp`, `agent-openai`, `agent-webhook`, `agent-agentcore`, `agent-copilot-studio`, `agent-vertex` (category `agent-source`). Each has `describe` (test connection) and `invoke` (send a task, returns `{text}`). A credential is only sent to hosts listed in its `allowedHosts` (set automatically from the source URL when an agent is imported). See ARCHITECTURE section 27.

