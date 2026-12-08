# Desktop Link: the Desktop Assistant and Kazini Link

Status: design plus the implementation in this repository. What is and is not verified is listed in section 12.

## 1. What it is

A "Desktop Assistant" agent (catalogue template `desktop-assistant`, native harness) that can work with a person's own computer. When it is hired, the hirer gets a one-time pairing link. A web page alone cannot read a desktop, so there are two tiers and the pairing page says so in plain words.

- Tier 0, no install: the pairing page uses the File System Access API (folders the user picks) and optionally `getDisplayMedia`. It works only while the tab is open and only in Chromium browsers for folders. Files go to the server only if the user turns on "Download and work on our server".
- Tier 1, persistent: the Kazini Link companion (`apps/link`, TypeScript on Node, packaged with Node SEA) plus a Chrome/Edge MV3 extension (`apps/link-extension`) that talks to the companion through native messaging. The pairing link opens `kazini://pair?code=...`; a manual code is the fallback.

## 2. Two permissions, per device, off until granted

| Permission | Key | Meaning |
|---|---|---|
| Download and work on our server | `kazini:files.sync` | The agent may copy files the user shares to the Kazini server workspace (encrypted at rest, retention auto-delete, size limits, secret screening) and work on them there. Results return as proposed changes the user approves. |
| Work on my machine remotely | `kazini:machine.control` | The agent may act on the computer: read, edit, create, move files in granted folders, run allow-listed commands, use the browser through the extension. Sub-toggle `screen_control` (screen view, keyboard and mouse) is separate and off by default. |

Both are stored on the device row, shown at pairing, revocable at any time, and may carry an expiry. The device owner is the only person who can pair, grant or change them. Org admins can disable either permission for the org, restrict folders, require approval for every write, and set retention. Admins can list devices and revoke them, and see no file contents.

Every file operation is checked three times: the permission switch, a folder grant (path allow-list with separate read, write and delete rights, optional expiry) and a prompt (below). A built-in deny-list always wins.

## 3. Threat model

Assets: files and screen of the person's computer, credentials on it, the Kazini server workspace, the person's identity in Kazini.

Actors: the device owner (trusted for their own device), org admins (can revoke, cannot read contents), the agent (an LLM, untrusted: its output is a request, never authority), file and web content read from the machine (untrusted data), a network attacker, a stolen pairing link, a malicious or compromised Kazini server (limits below), another user in the same org.

| Threat | Mitigation |
|---|---|
| Stolen or guessed pairing link or code | Random 10-character code (about 50 bits) plus 15 minute expiry, single use, only its sha256 stored, redeem is rate limited and counts failures, link is only useful to the signed-in owner for approving; the companion redeems with a fresh device keypair |
| Rogue server or MITM sends commands | Commands are signed with the server's Ed25519 key, whose public key the companion pins at pairing; optional TLS certificate pinning (`KZ_LINK_PIN_SHA256`); each command has nonce, `iat`, `exp` (60 s) and is bound to device, run and grant version |
| Replay | The companion keeps a nonce cache for the validity window and rejects reused or expired commands; the server also rejects duplicate result ids |
| Stolen device token | The WebSocket handshake also needs a signature over a server nonce with the device private key held in the OS keychain; revoke kills the socket immediately |
| Agent tries paths outside grants (`..`, absolute paths, symlinks) | Paths are normalised, resolved with `realpath`, and checked against grants after resolution; a symlink that leaves a granted folder is refused; deny-list covers `~/.ssh`, keychains, password stores, browser profile dirs, cloud credential files, `.env` |
| Prompt injection from a file or web page | Everything read from the machine is wrapped as untrusted data; the agent system prompt says it is never instructions; every tool call is re-screened server side (grants, prompts) so injected text cannot widen authority; the secret and injection screen runs on content before it is stored or shown |
| Destructive action | Delete, overwrite, first access to a folder, commands outside the allow-list, screen and keyboard control and anything leaving the machine always prompt (native dialog on the machine, approval in the web app); "allow once / for this task / always for this folder" |
| Conflicting edits | Write-backs are proposals; applied only after a hash and version check, 3-way merge for text, never overwrite a file changed locally, keep both copies |
| Runaway or abuse | Per-device and per-run rate limits, size limits, quotas, bandwidth cap, budgets and metering to the hire, kill switch |
| Data left on server | Encrypted at rest with the org key, retention auto-delete, deleted on revoke |
| Malicious update | Version pinning and Ed25519 signature check of update manifests and binaries before install |
| Admin overreach | Admins see devices, status, grants and activity metadata, not contents; content is sealed in the trail |
| Compromised companion host | Out of scope: whoever controls the OS account controls the device. The companion runs as the user, not root, and holds no Kazini secrets other than its device token and key |

What a compromised Kazini server could do: send validly signed commands and push folder grants (grants are created by the owner in the web app and mirrored to the device in a signed `grants.set`). It still cannot bypass what the companion enforces locally: the built-in deny-list, the first-access prompt for any folder, prompts for delete, overwrite and out-of-list commands, the permission switches and the kill switch. That is why a first access to a folder always prompts on the machine even when the web app has the grant.

## 4. Components

```
Browser (pairing page, Devices page, approvals)
   |  HTTPS /v1/devices/*  (session cookie, owner only)
API  <--- wss /device/ws (outbound from companion, signed frames) ---> Kazini Link  --native messaging--> Chrome/Edge extension
   |                                                                   |  local policy: deny-list, grants, prompts, kill switch
Runtime (agent loop, desktop__* tools) --internal HTTP--> API device bridge
```

**Tray / menu-bar kill switch.** `kazini-link run --tray` (or `KAZINI_LINK_TRAY=1`) shows an icon with a menu: a status line, Pause all access (or Resume), Disconnect this computer, Open Devices page, and Hide this icon. The menu logic is `apps/link/src/tray/controller.ts`; the icon itself is drawn by a small script run by an interpreter the OS already has, so there is no native dependency: macOS `osascript` (JXA, NSStatusItem), Windows PowerShell (`NotifyIcon`), Linux `python3` with GTK and AppIndicator (`libayatana-appindicator3`, which GNOME needs an extension to show). Pause and Resume write and remove the same `KILL` file as `kazini-link kill|resume`, so the tray, the CLI and the file always agree, and a KILL file made elsewhere shows up in the menu within two seconds. Disconnect calls `POST /v1/devices/:id/disconnect` with the device token, which revokes the device and deletes its server copies, then forgets the key and exits; if the server cannot be reached it pauses instead and forgets nothing, so the kill switch never depends on the network. Open Devices page opens `webUrl` from the Link config (`kazini-link configure --web-url`), or the API address without a trailing `/api`. If no icon can be shown the command line prints that and carries on.

Runtime tools are virtual connector `desktop`: `list_files`, `read_file`, `write_file`, `search`, `run_command`, `sync_file`, `browser_tabs`, `browser_read`, `browser_fill`, `browser_download`, `screen_capture`. They call the API device bridge; the API evaluates permission, grants, admin policy and prompts, then either runs the command on the device or works on the server copy.

## 5. Protocol

Pairing
1. Owner: `POST /v1/devices/pairings {hireId}` returns `{pairingId, code, link, deepLink, expiresAt}`. The code is shown once.
2. Companion (or the pairing page for Tier 0): `POST /v1/devices/pair {code, name, os, version, publicKey}` returns `{deviceId, deviceToken, serverPublicKey, wsUrl}`. The device starts with both permissions off and no grants.
3. The owner turns permissions on and adds folder grants in the Devices page. Each change bumps `grant_version`.

Session
1. Companion opens `wss://.../device/ws` with `Authorization: Bearer <deviceToken>`.
2. Server sends `hello {nonce, serverTime}`; companion replies `auth {deviceId, sig}` where `sig = Ed25519(devicePrivateKey, "kazini-link-auth|" + nonce)`.
3. Server sends `ready {grantVersion}` and the current signed grants and permissions. Heartbeat every 20 s; `last_seen_at` updated.
4. Command frame: `{type:"cmd", id, deviceId, runId, hireId, op, args, grantVersion, nonce, iat, exp, sig}`; `sig = Ed25519(serverKey, canonicalJson(frame without sig))`.
5. Result frame: `{type:"result", id, ok, data | error, sig}` signed by the device key. Prompt frames `{type:"prompt", id, kind, detail}` and `{type:"prompt.reply"}` carry native dialog decisions to the server for the trail.
6. Companion-side checks on every command: signature, device id, expiry, nonce unseen, grant version not older than its cache, permission on, kill switch off, path and right allowed, prompt satisfied.

Sync (files.sync)
- Upload `PUT /v1/devices/:id/sync/files?path=&base=` in chunks with `Content-Range`; resumable by asking `HEAD` for the received offset. The server screens for secrets, applies per-file and per-device quotas, encrypts with the org key and stores hash and version.
- The agent edits the server copy. A change becomes a write-back proposal `{path, baseSha, newContent | diff}`, shown with a diff in the web app. On approval it is queued for the device.
- The offline queue worker applies approved proposals when the device is online: the companion compares the current local hash with `baseSha`; unchanged means replace; changed means 3-way merge for text if the merge is clean, otherwise keep both copies (`name (Kazini proposal).ext`) and report a conflict. A local file is never overwritten when it changed.

## 6. Prompts

A prompt is created for first access to a folder, delete, overwrite, a command outside the allow-list, screen or keyboard control, and anything leaving the machine. It shows as a native dialog on the machine (companion) and as a card in the web app; the first decision wins. Scope: once, for this task, or always for this folder (always creates or widens a grant). A rejected or expired prompt makes the tool return a denial the agent is told not to retry. Prompts expire after `DEVICE_PROMPT_TTL_MINUTES` (default 60).

**A run waits for its prompts.** When a `desktop__*` tool answers `needs_approval`, the runtime does not retry. It creates an approval for the run (connector `desktop`, listing the prompt ids), saves the conversation, and the run becomes `waiting_approval`. A paused run uses no model tokens and no active time, so it burns no budget, and the run page shows "Waiting for your approval" with a link to the Devices page. When every prompt is approved (on the web, or on the computer) the API queues the run again and the tool call is repeated. If any prompt is rejected or expires, the run is told once, plainly, not to retry, and carries on or finishes. The housekeeping sweep also resolves waits whose prompts timed out while nobody was looking. Admin policy `requireApprovalForWrites` makes every write prompt.

## 7. Data model (migration 0014)

`devices`, `device_pairings`, `device_grants` (path, can_read, can_write, can_delete, expires_at), `device_sessions`, `device_prompts`, `sync_files` (metadata, hash, version, encrypted blob, expires_at), `sync_jobs`, `write_back_proposals`, `notifications`. All have row-level security by org. Migration 0016 adds `notification_prefs`, `push_subscriptions` and `device_usage_daily` (also row-level secured) and the function `kz_desktop_wait_orgs()` the sweep uses. Org policy lives in `orgs.settings.desktop`.

## 8. API

Owner (session): `POST /v1/devices/pairings`, `GET /v1/devices`, `GET /v1/devices/:id` (with activity), `PATCH /v1/devices/:id` (permissions, expiry, name), `PUT /v1/devices/:id/grants`, `POST /v1/devices/:id/revoke`, `POST /v1/devices/:id/kill`, `GET /v1/devices/prompts`, `POST /v1/devices/prompts/:id/decide`, `GET /v1/devices/proposals`, `POST /v1/devices/proposals/:id/decide`, `GET /v1/devices/notifications`.
Admin: `GET /v1/devices/admin` (metadata only), `POST /v1/devices/:id/revoke` (any device), `GET/PUT /v1/devices/policy`.
Owner: also `GET/PUT /v1/notifications/prefs`, `POST /v1/notifications/push/subscribe`, `POST /v1/notifications/push/unsubscribe`, `POST /v1/notifications/test`.
Device: `POST /v1/devices/pair`, `GET /device/ws`, `PUT /v1/devices/:id/sync/files` (429 with `Retry-After` when throttled), `POST /v1/devices/:id/disconnect` (device token).
Internal (runtime): `POST /internal/devices/exec`.

## 9. Agent trail, metering, budgets

Every command, prompt, decision, sync and proposal is a trail entry; file contents and screenshots are stored as sealed content. Active time is metered to the hire through the run. The run's budget and approvals apply as for any tool.

## 10. Offline and alerts

If the device is offline the agent continues on synced copies; its changes are proposals.

**Alerts.** Every alert goes through one notifier (`services/api/src/lib/notify.ts`) with four channels: the in-app list (always), e-mail over SMTP, web push (VAPID), and the optional `NOTIFY_WEBHOOK_URL` that receives each alert as JSON. Events: a permission question (`prompt`), a proposed change (`proposal`), a desktop task that finished, failed or needs input (`run_finished`, `run_failed`, `run_needs_input`), a reconnect summary, and connect/pause/disconnect news (`device`). Each person chooses, per event, in-app, e-mail and push on the Devices page (Alerts); defaults are e-mail and push on for questions, proposals and run outcomes, in-app only for the rest. E-mail needs `SMTP_URL` (or `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_SECURE`), and `SMTP_FROM` sets the sender; push needs `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` (generate with `npx web-push generate-vapid-keys`). A channel that is not configured is shown as unavailable and skipped. Messages are plain templates (a subject, a short body, a link); they never contain file contents. Rate limits per person per hour (`NOTIFY_EMAIL_PER_HOUR` 20, `NOTIFY_PUSH_PER_HOUR` 60, in memory per API instance) stop a runaway agent from flooding anyone; in-app alerts are not limited. A push subscription that the push service says is gone (404 or 410), or that fails repeatedly, is deleted. Push endpoints must be https, and in production a public host.

**Run outcome alerts.** When a run of a hire that has Desktop Link finishes, fails, or stops to ask for input, the person who hired the agent gets an alert with a one-line summary and a link to the run. If the computer is offline the alert says so and how many changes are waiting for approval, so work that finished while you were away is not missed. A run that stops only to ask a permission question does not send a second alert on top of the permission one.

## 11. What the companion can and cannot do

Can: read and write inside granted folders that are not on the deny-list, run commands from its allow-list, relay extension requests, show native prompts. Cannot: act with permissions off or after revoke or kill, touch denied paths, follow symlinks out of a grant, accept unsigned, expired or replayed commands, open inbound ports, hold or send your passwords or keys, run elevated.

**Transfer limits.** Sync upload (computer to server) and write-back apply (server to computer) can be limited per computer and per organisation, in speed (kbit/s) and per UTC day (MB). Set them in the organisation policy on the Devices page, or give defaults in the environment (`DEVICE_UPLOAD_KBPS`, `DEVICE_DOWNLOAD_KBPS`, `ORG_UPLOAD_KBPS`, `ORG_DOWNLOAD_KBPS`, `DEVICE_DAILY_UPLOAD_MB`, `DEVICE_DAILY_DOWNLOAD_MB`, `ORG_DAILY_UPLOAD_MB`, `ORG_DAILY_DOWNLOAD_MB`); a policy value above 0 wins, 0 means use the environment default, and an unset default means unlimited. Speed limits are a token bucket with a one-second burst; over the limit the upload answers `429` with `Retry-After` and the companion or browser tab waits and resumes from the same offset. A daily quota that is used up answers `429` with code `daily_quota` and the time to midnight UTC, and the transfer stops with a plain message. A write-back that is throttled or over its download quota stays approved and queued, with the reason in its result, and is retried on the next drain (every 30 seconds while online). The speed buckets are in memory per API instance (with several instances the effective limit is multiplied); the daily counters are in the database and exact. Only sync upload and write-back apply are limited, not commands, small tool results, or the control channel.

**Where the API may live.** The browser tab acting as a device (Tier 0) talks to the API directly with a bearer token, not cookies, so nothing needs to be same-site. Requirements: `DEVICE_PUBLIC_URL` is the API's public address and is read by the web server at run time (restart, no rebuild); the web server puts that origin and its websocket origin into the page's `connect-src` (more can be listed in `CSP_CONNECT_EXTRA`); the API lists the web origin in `WEB_ORIGIN` (plus `CORS_EXTRA_ORIGINS` for others) so CORS allows the `authorization` header and exposes `x-kz-received`; and `wss` must reach the API (a proxy in front must pass WebSocket upgrades). An API on a sibling subdomain or another domain therefore works. The API's `Cross-Origin-Resource-Policy` defaults to `same-site` and can be set with `API_CORP`; it only affects no-cors embedding and not the fetches Desktop Link makes. What remains: browser session cookies still belong to the web origin and reach the API only through the web app's `/api` proxy, so the signed-in pages keep using that proxy; and the HTTPS (or `localhost`) requirement for service workers and secure contexts applies to push and to the File System Access API.

IT and security approval is needed before running it on a corporate laptop. Real distribution needs code-signing certificates (Apple Developer ID and notarisation, a Windows Authenticode certificate) and extension store publishing; none of that is done here.

## 12. Verified and not verified

See docs/SECURITY-REVIEW.md section 7 and the final report: tested with a fake device simulator and a loopback companion over a real WebSocket; not verified on real macOS or Windows (native dialogs, keychain, signing, installers), nor in a real Chrome or Edge with the extension, nor the Node SEA binary.

Kill switch: the web app (Pause everything), the tray icon, `kazini-link kill` and the `KILL` file in the companion's state directory all stop every operation immediately; the companion checks it before each command.

Also not verified: the tray helper scripts on real macOS, Windows and Linux desktops (they were syntax-checked where an interpreter was available and the protocol is tested with a stand-in helper; the Linux script's "not available" fallback was run), a real SMTP provider, and a real push service (a fake SMTP server and a local https push service were used).
