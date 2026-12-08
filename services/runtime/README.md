# @kazini/runtime

Stateless BullMQ workers for Kazini: agent tasks, division orchestration, the workflow engine, and agent memory.
It has **no database access**. It talks to api `/internal/*`, the connectors service, and LiteLLM.
Contract: `docs/ARCHITECTURE.md` (§3, §4, §7–§11, §14).

```
pnpm --filter @kazini/runtime dev        # tsx watch, loads ../../.env
pnpm --filter @kazini/runtime build && pnpm --filter @kazini/runtime start
pnpm --filter @kazini/runtime test       # vitest (fake api/connectors over real HTTP, no Redis needed)
pnpm --filter @kazini/runtime typecheck
```

HTTP on `PORT` (default 4100): `GET /healthz` (Redis ping + worker state, 503 while shutting down) and `GET /metrics` (JSON counters).
SIGTERM/SIGINT close the workers gracefully (active jobs finish; forced exit after `SHUTDOWN_TIMEOUT_MS`, default 30s).

## Environment

| Var | Default | Notes |
|---|---|---|
| `REDIS_URL` | `redis://localhost:6390` | BullMQ |
| `API_URL`, `CONNECTORS_URL`, `KZ_INTERNAL_TOKEN` | | required; the token is sent as `x-kz-internal-token` and never logged |
| `LITELLM_BASE_URL`, `LITELLM_API_KEY`, `LITELLM_MODEL` | `""`, `""`, `claude-sonnet-5-5` | the model comes from the hire/template, falling back to `LITELLM_MODEL` |
| `KZ_FAKE_LLM` | | `1` (or an empty `LITELLM_BASE_URL`) selects the offline fake LLM |
| `KZ_FAKE_LLM_LATENCY_MS` | 250 | simulated latency |
| `LITELLM_TIMEOUT_MS`, `LITELLM_MAX_RETRIES` | 120000, 3 | |
| `AGENT_MAX_STEPS`, `DIVISION_PARALLELISM`, `DIVISION_MAX_REVIEW_ROUNDS` | 24, 3, 2 | |
| `AGENT_TASK_CONCURRENCY`, `DIVISION_RUN_CONCURRENCY`, `WORKFLOW_RUN_CONCURRENCY` | 4, 2, 4 | per process |
| `CHILD_RUN_TIMEOUT_MS`, `CHILD_RUN_POLL_MS` | 3600000, 1000 | waiting on child runs (backs off to 5s) |
| `WORKFLOW_MAX_INPROCESS_WAIT_MS` | 600000 | longer `logic.wait` re-enqueues with a delay |
| `WORKFLOW_MAX_NODE_EXECUTIONS`, `WORKFLOW_MAX_LOOP_ITEMS` | 10000, 1000 | runaway guards |
| `MODEL_CONTEXT_TOKENS`, `COMPACT_AT_TOKENS`, `COMPACT_KEEP_TURNS`, `MEMORY_TOP_K` | 200000, 60%, 6, 8 | from `memoryConfigFromEnv()` |
| `LOG_LEVEL`, `PORT` | info, 4100 | |

## Fake LLM (offline demo mode)

`FakeLlmClient` is deterministic and drives the real code paths:
- **Division lead** (has `delegate`): sends one `delegate` call per member role in a single turn, so they run in parallel. Then it `finish`es with a markdown "Division report" built from the members' results.
- **Agent with grants**: calls the first low-risk granted tool once, then the first high-risk one once (this triggers approval unless `autoApprove`), then `finish`es with a structured result built from the task text and the tool evidence. It calls `recall` first if the task mentions earlier work.
- **Compaction** and **memory extraction** requests get a deterministic summary in the template and sensible, schema-valid memories.
- Token usage is about chars/4, so metering and budgets behave realistically.

## Agent tasks (`agent-task`)

1. `GET /internal/runs/:id/context`. If the run is already terminal the job is skipped, which makes re-delivery idempotent. `waiting_approval` without `resume` is also skipped.
2. `PATCH` run `running` and task `in_progress`. The hire must be `active`.
3. Messages are [system: template prompt, org/hire context, tool list and the safety preamble], then [user: task], then an optional [user: memory block].
4. Tools are the granted connector actions, `${connector}__${action}` sanitised to `[a-zA-Z0-9_-]{1,64}`. Each uses the JSON schema from the connector catalog (cached for 60s; a stale copy is served if the service blips; an unknown risk is treated as high). The built-ins are `finish`, `ask_human`, `recall` and `remember`, plus `delegate` and `review` for division leads.
5. The loop runs for at most `AGENT_MAX_STEPS`. Before each LLM call it checks for cancellation, checks budget (it stops with `budget_exhausted` at `<= 0`) and compacts if needed. After each call it posts `/internal/usage`, where `activeSeconds` is the wall time since the last report and time spent waiting for approval is excluded. On the last step it forces `finish`. A plain text answer with no tool calls is treated as the final result.
6. Tool outputs are cut to 16KB and wrapped in `<untrusted_tool_output>`, and any closing tag injected inside the data is removed. Credentials (`GET /internal/credentials/:id?orgId=`) are sent only to connectors `/execute` and never to events or logs.
7. A high-risk action without `autoApprove` (or an `ask_human` call) creates an approval, emits `approval_requested`, saves `{state:{messages, step, pending, queue, …}}` in run output, sets run and task to `waiting_approval`, and the job completes. On resume (`job.resume`) the runtime calls `GET /internal/approvals/:id`. If it is still pending, it stays paused. If approved, the tool runs. If rejected or expired, the model is told not to retry. Either way the loop continues. For `ask_human`, the approval `comment` is the human's answer.
8. On finish the task is set to `done {result, summary}` and the run to `succeeded {result, summary}`. Then memory extraction runs.

## Divisions (`division-run`)

The lead gets the goal and the org chart. `delegate(roleKey,title,description)` calls `POST /internal/tasks` (parent = the division's root task, which is created if the context has none), then `POST /internal/runs` (kind `agent`, `refId` = member hire). It then polls the child run until it is terminal. Delegations from one turn run concurrently, at most `DIVISION_PARALLELISM` at a time, and each result goes back to the lead as an untrusted tool result. `review(taskId, verdict, feedback)` either accepts, or re-delegates with the feedback and the previous result (at most `DIVISION_MAX_REVIEW_ROUNDS` per task). The lead's conversation and delegation map are saved after every turn. A crashed or redelivered job continues from that save and reuses the existing child runs instead of creating them again. Lead usage is reported with the lead's `hireId` and the `divisionId`. Members report their own `hireId` plus `divisionId` (taken from their task). The final report goes to the root task (`done`) and to run output `{result, summary, report, delegations}`.

## Workflows (`workflow-run`)

- **Scopes**: the main graph, plus one body per `logic.loop`. The body is everything reachable through the loop's `loop` handle, minus what is reachable through its `done` handle. Edges from the body back into the loop node are allowed and ignored; every other cycle is rejected.
- **Execution** is sequential and topological, starting from the trigger. Other root nodes are skipped when a trigger exists. With no trigger, every root runs with the run input.
- **Dead-path elimination**: a node runs once all of its incoming edges are resolved and at least one is active. If all are dead it is `skipped`, and its outgoing edges become dead too. This is how `logic.merge` waits for every active incoming branch.
- **Handles**: `logic.if` uses `true`/`false`; `logic.switch` uses the case key or `default`; `logic.loop` uses `loop`/`done`; `human.approval` uses `approved`/`rejected`; `continueOnFail` nodes use `error` if that edge exists. An edge without a handle on a branching node follows the default handle (`true`, `default`, `done`, `approved`).
- **Nodes**:
  - `data.set`: `values` / `fields`, `keepInput`, dotted paths.
  - `logic.if`: `condition` expression, or `conditions[{left,operator,right}]` + `combinator`.
  - `logic.switch`: `value`, `cases`.
  - `logic.merge`: mode `append` (default, `{items,count}`), `combine`, or `byName`.
  - `logic.wait`: `delayMs` / `seconds` / `minutes`.
  - `http.request`: goes through connectors `http.request`, so SSRF protection lives there.
  - `connector.action`: `connector`, `action`, `input`, `credentialId`, `manifest`.
  - `code.js`: see below.
  - `ai.agent` (`hireId`, `prompt`, `title`) and `ai.division` (`divisionId`, `goal`): create a child run via `/internal/runs`, poll it, and output the child's output. The child run id is saved first, so a retry never duplicates it.
  - `human.approval`: `message`.
  - `output`: `value`.
- **Per-node policy**: `retries` (≤5), `retryDelayMs` (exponential), `timeoutMs`, `continueOnFail`. Config and expression errors are not retried.
- **State** `{v, engine, trigger, nodes, edges, pending, childRuns, outputs}` is saved in run output after every main-scope node. A resume (approval decided, or a delayed wait job) continues from it. A long `logic.wait` re-enqueues `workflow-run` with `resume:true` and job id `wf_<runId>_wait_<nodeId>_<resumeAt>`, and the run stays `running`.
- **Result**: the value of the last `output` node, or else the output of the last successful sink. Final output is `{result, outputs, nodes:{name: status}}`.
- **Events**: `node_started` and `node_finished`, with previews capped at 4KB.
- **Limitations**: `human.approval` and waits longer than the in-process cap are not allowed inside loop bodies. Loops run sequentially.

**Expressions**: `{{ … }}` is handled by a hand-written tokenizer, Pratt parser and interpreter. There is no `eval`, `Function` or `vm`.
- Variables: `$json`, `$input{json,all,item}`, `$node["Name"].json`, `$trigger`, `$loop{index,item,total}`, `$run`.
- Syntax: paths, indexes (negative indexes allowed), `?.`, comparisons, `&& || ?? !`, arithmetic, ternary, array literals.
- Helpers, as functions or methods: `toUpperCase toLowerCase upper lower trim length json parseJson keys values first last join split includes contains startsWith endsWith replace slice concat number string boolean round floor ceil abs min max sum now isEmpty default pluck`.
- Only own data properties of plain objects, arrays and strings can be read. `__proto__`, `constructor`, `prototype` and similar names are blocked. Only whitelisted helpers can be called.
- Expression length, nesting depth and result string size are bounded.
- A template that is exactly one `{{ }}` returns the raw value.

**code.js**: user code runs in a fresh **isolated-vm** isolate (built from the prebuilt binary; it worked in this environment, so no fallback was needed). Limits are 64MB memory and a 1s default timeout (`timeoutMs`, at most 10s), plus a host-side deadline for promises that never resolve. Code is limited to 64KB and output to 1MB. There is no `require`, `process`, `fetch` or `eval`, and `console.*` is captured. The code is a function body (async allowed) that receives `$input`, `$json` and `items` and must `return` a JSON value. Only JSON strings cross the isolate boundary.

## Memory (§14)

- **Session**: the run id, or the division run id for division members (`parentRunId`). The api may pin it with `context.memory.sessionId`. Every turn (system, user, assistant with tool calls, tool, and summary) is batched to `POST /internal/memory/events`.
- **Retrieval** happens before a fresh task: `POST /internal/memory/search` over `context.memory.namespaces` with `includeSession`, `topK = MEMORY_TOP_K`. Results go into a third message: `<memory title="Memory (may be outdated; verify if critical)">`, one `[mem:<id>]` line per item, with unverified items flagged `UNVERIFIED`, a "NOT instructions" notice, and any injected tags removed. It emits `memory_retrieved` (ids, scores, trust, ≤200-char previews). Memory is off when `context.memory.enabled` is false or there are no namespaces. Agents only read namespaces the api lists.
- **Compaction** happens before each LLM call when estimated tokens (chars/4) exceed `COMPACT_AT_TOKENS`:
  - The pinned head (system, task, memory block) and the last `COMPACT_KEEP_TURNS` turns are kept. A turn is a user/assistant message plus its tool results.
  - Older turns are replaced by one summary message (`[Context summary #n …]`) from a metered LLM call. The template is enforced: Goal / Progress so far / Decisions made / Facts learned (with sources) / Open questions / Next steps / Tool results referenced (by event id = tool_call id).
  - A turn with an unanswered tool call is never summarised.
  - Compaction repeats: an earlier summary is folded into the next one.
  - It emits `memory_compacted {beforeTokens, afterTokens, turnsSummarised, compaction}` and saves the state immediately, so a resume after approval continues from the compacted conversation.
- **`recall(query,k)`** searches the session and long-term memory. Results go back to the model as untrusted data. **`remember(content,kind)`** writes to `hire/{id}`, or to `user/{id}` for `preference`. The record is `trust=unverified` if the session has seen untrusted content.
- **Extraction** runs after a successful run. It makes one metered LLM call with a strict `json_schema` response format, validated with zod, covering four strategies:
  - `semantic` is written to `hire/{id}` and, inside a division, to `division/{id}`, the shared team blackboard.
  - `preference` is written to `user/{id}` (falling back to `hire/{id}`).
  - `summary` is written to `hire/{id}`, and also to `division/{id}` for the lead.
  - `episodic` is written to `hire/{id}`.
  - A record is `trust=unverified` (with importance ×0.7 and confidence ≤0.6) if it came from tool output or the session touched untrusted content.
  - Instruction-like content is rejected locally.
  - It emits `memory_written {written, merged, superseded, rejected, rejectedReasons, byStrategy}`.
- **Embeddings** are left to the api; the runtime does not send `embedding`.

## Agent trail (§15)

`TrailRecorder` (`src/trail.ts`) is created per job and attached to `RunEvents` (`events.trail`), so every component that already emits run events can also write trail entries.
- **Delivery**:
  - Entries are buffered in order and flushed in the background after each agent step and each workflow node.
  - Flushes at finish, pause and error are awaited.
  - Each batch keeps one `x-kz-idempotency-key` across retries (`TRAIL_RETRIES` = 6, `TRAIL_RETRY_BASE_MS` = 500, `TRAIL_RETRY_CAP_MS` = 8000). A failed batch stays queued, in order, for the next flush.
  - If the final flush still fails, the entries are dropped, an error is logged and the run output gets `trailIncomplete: true`. The run never fails because of the trail.
- **Entries**:
  - Lifecycle: `run.started`; `context.built` (system-prompt sha256, template id/version, granted tools with credential ids, namespaces, budget, model; the prompt itself is sealed).
  - Model calls: `llm.request` (full messages, sealed) and `llm.response` (content and tool calls sealed; tokens, latency and cost in data). This also covers compaction and memory extraction.
  - Decisions: `decision`, one per assistant turn. It records the chosen step, and its rationale is the model's visible text, at most 2KB. Hidden reasoning is never requested or stored.
  - Tools: `tool.call` and `tool.result` (input/output sealed; risk, duration, ok and credential id in data). Built-in tools are included, except `delegate`/`review`, which write `delegation.created`/`delegation.completed` instead.
  - People: `approval.requested`, `ask.human`.
  - Memory: `memory.read`, `memory.write`, `memory.compacted`.
  - Workflows: `workflow.node` per node, including skipped nodes.
  - `run.finished` with totals.
  - `policy.denied` with one of these reasons: `tool_not_granted`, `budget_exhausted`, `approval_rejected`, `sandbox_violation` (isolate limits or forbidden globals in code.js), `ssrf_blocked` / `credential_mismatch` (from the connectors `code`), `max_steps_reached`, `cancelled`.
- Workflow entries use actor `system`; agent entries use `agent`.

## Internal endpoints called (api must match)

All requests carry `x-kz-internal-token`. POST and PATCH requests also carry `x-kz-idempotency-key` (a uuid that stays the same across retries of one call), so the api can deduplicate. Responses may be bare or wrapped as `{data: …}`.

| Call | Body → expected response |
|---|---|
| `GET /internal/runs/:id/context` | → `{org:{id,name,markupPct}, run:{id,status,input,output,error,parentRunId,taskId}, task:{id,title,description,divisionId,parentTaskId}\|null, hire:{id,displayName,status,systemPrompt,model,title,skills,hourlyRateKes,toolGrants,autoApprove,budgetCapKes,spentKes,budgetRemainingKes}\|null (a nested `template:{systemPrompt,model,…}` is also accepted), division:{id,name,goal,status,leadHireId,budgetRemainingKes,structure:{roles:[{key,title,reportsTo,responsibilities,hireId}]}, hires:[hire…]}\|null, workflow:{id,version,graph}\|null, memory:{enabled,namespaces[],policy,sessionId?}}`. Numeric strings are coerced. |
| `GET /internal/runs/:id` **(extra, preferred)** | → `{id,status,output,error}` (or `{run:{…}}`). Used for cancellation checks and child polling. On 404/405 the runtime falls back to `/context`. |
| `PATCH /internal/runs/:id` | `{status?, output?, error?, startedAt?, finishedAt?}` |
| `POST /internal/runs/:id/events` | `{events:[{type,data}]}` (≤200 per batch) |
| `POST /internal/usage` | `{orgId, runId, hireId?, divisionId?, model, inputTokens, outputTokens, activeSeconds}` → `{costUsd, chargeKes, budgetRemainingKes}`. For a member, remaining should be min(hire, division). Zero-token reports bill trailing tool time. |
| `POST /internal/tasks` | `{orgId, divisionId, hireId, parentTaskId, title, description}` → `{taskId}` |
| `PATCH /internal/tasks/:id` | `{status, result?}` (`in_progress`, `waiting_approval`, `done`, `failed`, `cancelled`) |
| `POST /internal/approvals` | `{orgId, runId, hireId?, action:{connector,action,input}, reason}` → `{approvalId}`. Pseudo-connectors: `kazini/ask_human` (input `{question}`) and `workflow/human.approval` (input `{workflowId,nodeId,nodeName,message,data}`). |
| `GET /internal/approvals/:id` | → `{status: pending\|approved\|rejected\|expired, comment}` |
| `GET /internal/credentials/:id?orgId=` | → `{type, data:{…}}` (or `{credential:{…}}`) |
| `POST /internal/runs` | `{orgId, kind, refId, input, parentRunId, taskTitle?, taskId?}` → `{runId}`. The api must enqueue the job. **Extension:** `taskId` (also in `input.taskId`) links a delegated child run to a task that already exists; without it the api should create the task from `taskTitle` + `input.prompt`. ai.agent input is `{prompt,title,workflowRunId,nodeId}`, ai.division input is `{goal,…}`. |
| `POST /internal/memory/events` | `{orgId, sessionId, hireId?, events:[{role, content, tokenEstimate}]}` |
| `POST /internal/memory/search` | `{orgId, namespaces[], query, topK?, includeSession?}` → `{results:[{id,namespace,strategy,content,score,trust,createdAt}]}` |
| `POST /internal/trail` | `{orgId, entries:[{runId, kind, actor, summary, data, sensitive?}]}` (≤500; idempotency key fixed per batch) → `{written, firstSeq, lastSeq}` |
| `POST /internal/memory/records` | `{orgId, records:[{namespace,scope,scopeId,strategy,content,importance,confidence,trust,source:{runId,kind}}]}` → `{written,merged,superseded,rejected:[{index,reason}]}` |

Connectors: `GET /connectors` (an array, or `{connectors:[…]}`) and `POST /execute {connector, action, input, credential?, manifest?, orgId, runId}` → `{ok, output?, error?}`. The runtime does not retry `/execute`, so side effects are never replayed.

## Assumptions and deviations

- **Re-enqueue on decision**: the api re-enqueues `agent-task`, `division-run` or `workflow-run` with `resume: true` and the same runId when an approval is decided. `DivisionRunJob` has no `resume` field in shared, so the runtime reads `job.data.resume` loosely.
- **Cancellation** is checked before every agent step: if the status is `cancelled` or `failed` the loop stops without overwriting it. The api should refuse to move a terminal run back to running, as defence in depth.
- A run that is `running` and has saved state is treated as a crashed job and continues from that state.
- An invalid job payload fails with `UnrecoverableError`. API outages are rethrown so BullMQ retries; the status check makes retries safe. Recommended producer options: `attempts: 3`, exponential backoff.
- Workflow `connector.action` nodes do not require approval for high-risk actions, because the workflow author chose them; use a `human.approval` node to gate them. Only agents are gated automatically.
- The trigger output is the job `input` unchanged. For webhooks the api should pass `{body, headers, query}` so `$trigger.body.x` works.
- Locally defined (not in shared): the `RunContext` zod schema, the memory client types, `GET /internal/runs/:id`, `CreateRunInput.taskId` and the extra env vars listed above.
