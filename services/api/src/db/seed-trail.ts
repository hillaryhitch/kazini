/**
 * Demo backfill of the agent trail (§15) for the seeded historic runs, so the trail UI has realistic data.
 * Runs only for orgs whose trail is still empty (idempotent) and writes through appendTrail, so the
 * hash chain, sealing and screening are exactly what live entries get.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { tokenCostUsd, type PricingConfig } from "@kazini/shared";
import type { Db } from "./client.js";
import type { Vault } from "../lib/vault.js";
import { appendTrail, toDate, type TrailInsert } from "../lib/trail.js";

type RunRow = {
  id: string; org_id: string; kind: "agent" | "division" | "workflow"; ref_id: string; parent_run_id: string | null; status: string;
  started_at: string | Date | null; finished_at: string | Date | null; title: string | null; active_seconds: number;
  hire_name: string | null; hire_title: string | null; system_prompt: string | null; model: string | null; template_version: number | null;
  tool_grants: Array<{ connector: string; action: string; credentialId?: string }> | null; budget: string | null;
  [k: string]: unknown;
};
type Usage = { run_id: string; input_tokens: number; output_tokens: number; active_seconds: number; cost_usd: string; [k: string]: unknown };

type Planned = { at: number; entry: TrailInsert };

export async function seedTrail(db: Db, vault: Vault, opts: { orgIds: string[]; ownerUserId: string; ownerName: string; model: string; pricing: PricingConfig; divisionRoles: Array<{ key: string; title: string }>; log: (m: string) => void }) {
  for (const orgId of opts.orgIds) {
    const [has] = await db.execute<{ n: number }>(sql`select count(*)::int n from agent_trail where org_id = ${orgId}`);
    if ((has?.n ?? 0) > 0) continue;
    const runs = await db.execute<RunRow>(sql`
      select r.id, r.org_id, r.kind, r.ref_id, r.parent_run_id, r.status, r.started_at, r.finished_at, coalesce(t.title, w.name) title, r.active_seconds,
        h.display_name hire_name, tp.title hire_title, tp.system_prompt, tp.model, tp.version template_version, h.tool_grants,
        (h.budget_cap_kes - h.spent_kes)::text budget
      from runs r left join tasks t on t.id = r.task_id left join workflows w on w.id = r.ref_id and r.kind = 'workflow'
        left join hires h on h.id = case when r.kind = 'agent' then r.ref_id when r.kind = 'division' then (select lead_hire_id from divisions d where d.id = r.ref_id) end
        left join agent_templates tp on tp.id = h.template_id
      where r.org_id = ${orgId} and r.started_at is not null order by r.started_at`);
    if (!runs.length) continue;
    const usage = await db.execute<Usage>(sql`select run_id, input_tokens, output_tokens, active_seconds, cost_usd::text from usage_events where org_id = ${orgId} order by at`);
    const usageBy = new Map<string, Usage[]>();
    for (const u of usage) { const l = usageBy.get(u.run_id) ?? []; l.push(u); usageBy.set(u.run_id, l); }
    const children = new Map<string, RunRow[]>();
    for (const r of runs) if (r.parent_run_id) { const l = children.get(r.parent_run_id) ?? []; l.push(r); children.set(r.parent_run_id, l); }

    const plan: Planned[] = [];
    for (const r of runs) plan.push(...planRun(r, usageBy.get(r.id) ?? [], children.get(r.id) ?? [], opts));
    plan.sort((a, b) => a.at - b.at);
    await db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.org_id', ${orgId}, true)`);
      for (const p of plan) await appendTrail(tx, vault, orgId, [p.entry], { now: new Date(p.at) });
    });
    opts.log(`trail: backfilled ${plan.length} entries for org ${orgId}`);
  }
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function planRun(r: RunRow, usage: Usage[], kids: RunRow[], o: { ownerUserId: string; ownerName: string; model: string; pricing: PricingConfig; divisionRoles: Array<{ key: string; title: string }> }): Planned[] {
  const out: Planned[] = [];
  const start = toDate(r.started_at!).getTime();
  const end = r.finished_at ? toDate(r.finished_at).getTime() : start + 15 * 60_000;
  let t = start;
  const step = Math.max(2_000, Math.floor((end - start) / (8 + usage.length * 6)));
  const add = (entry: TrailInsert, gap = step) => { t = Math.min(end, t + gap); out.push({ at: t, entry }); };
  const title = r.title ?? "Task";
  const name = r.hire_name ?? "Agent";
  const model = r.model ?? o.model;

  if (r.kind === "workflow") {
    add({ runId: r.id, kind: "run.started", actor: "system", summary: `Workflow '${title}' started (manual trigger)`, data: { status: "running", kind: "workflow", trigger: "manual" } }, 0);
    const nodes: Array<[string, string, string]> = [["trigger", "trigger.manual", "Start"], ["scrape", "connector.action", "Scrape article"], ["summarise", "ai.agent", "Summarise"], ["approve", "human.approval", "Approve post"], ["slack", "connector.action", "Post to Slack"]];
    for (const [id, type, nm] of nodes) {
      if (type === "connector.action") {
        const [conn, act] = id === "scrape" ? ["web-scrape", "scrape"] : ["slack", "post_message"];
        add({ runId: r.id, kind: "tool.call", actor: "system", summary: `Workflow node '${nm}' called ${conn}.${act}`, data: { connector: conn, action: act, nodeId: id, risk: conn === "slack" ? "high" : "low" }, sensitive: { input: id === "scrape" ? { url: "https://www.centralbank.go.ke/", maxChars: 20000 } : { channel: "#leadership", text: "• CBK licensed 51 more digital credit providers…" } } });
        add({ runId: r.id, kind: "tool.result", actor: "system", summary: `${conn}.${act} succeeded in ${id === "scrape" ? 1840 : 420}ms`, data: { connector: conn, action: act, ok: true, durationMs: id === "scrape" ? 1840 : 420, nodeId: id }, sensitive: { output: id === "scrape" ? { title: "Central Bank of Kenya", chars: 18234 } : { ok: true, ts: "1732860000.000100" } } }, 1500);
      }
      if (type === "human.approval") {
        add({ runId: r.id, kind: "approval.requested", actor: "system", summary: "Workflow step 'Approve post' is waiting for a human: Post this summary to #leadership?", data: { nodeId: id, connector: "workflow", action: "human.approval", reason: "Post this summary to #leadership?" } });
        if (r.status === "waiting_approval") break;
        add({ runId: r.id, kind: "approval.decided", actor: "human", summary: `${o.ownerName} approved a workflow approval step`, data: { decision: "approved", decidedBy: o.ownerUserId, connector: "workflow", action: "human.approval" } }, Math.min(step * 3, 20 * 60_000));
      }
      if (type === "ai.agent") {
        const kid = kids[0];
        // The child agent run writes its own entries; the node waits for it.
        if (kid) t = Math.max(t, kid.finished_at ? toDate(kid.finished_at).getTime() : t);
      }
      add({ runId: r.id, kind: "workflow.node", actor: "system", summary: `Node '${nm}' (${type}) succeeded`, data: { nodeId: id, type, name: nm, status: "success", attempts: 1, durationMs: type === "trigger.manual" ? 2 : 1200 }, sensitive: { input: { preview: "…" }, output: { preview: "…" } } }, 500);
    }
    if (r.status !== "waiting_approval") add({ runId: r.id, kind: "run.finished", actor: "system", summary: `Workflow '${title}' succeeded (5 nodes)`, data: { status: "succeeded", totals: { nodes: 5 } } });
    return out;
  }

  // Agent or division lead.
  const grants = r.tool_grants ?? [];
  const tools = r.kind === "division" ? ["delegate", "review", "finish", "ask_human"] : [...grants.map((g) => `${g.connector}.${g.action}`), "web-search.search", "recall", "remember", "finish", "ask_human"];
  add({ runId: r.id, kind: "run.started", actor: "agent", summary: r.kind === "division" ? `${name} started the division goal '${title}'` : `${name} started task '${title}'`, data: { status: "running", kind: r.kind, inputSummary: title.slice(0, 200) } }, 0);
  add({ runId: r.id, kind: "context.built", actor: "agent", summary: `Built context for ${name}: ${tools.length} tools, model ${model}, budget KES ${Math.round(Number(r.budget ?? 0)).toLocaleString("en-KE")}`, data: {
    systemPromptSha256: sha(r.system_prompt ?? ""), templateVersion: r.template_version ?? 1, model, grantedTools: tools, namespaces: 3, budgetRemainingKes: Number(r.budget ?? 0),
  }, sensitive: { systemPrompt: r.system_prompt ?? "" } });
  add({ runId: r.id, kind: "memory.read", actor: "agent", summary: `Recalled 3 memories relevant to '${title.slice(0, 80)}'`, data: { via: "retrieval", count: 3, topScore: 0.82 } });
  const failed = r.status === "failed";
  usage.forEach((u, i) => {
    const last = i === usage.length - 1;
    add({ runId: r.id, kind: "llm.request", actor: "agent", summary: `Asked ${model} for step ${i + 1} (${3 + i * 2} messages, ~${u.input_tokens.toLocaleString("en-KE")} tokens)`, data: { model, step: i, messageCount: 3 + i * 2, tokenEstimate: u.input_tokens, tools: tools.length }, sensitive: { messages: [{ role: "system", content: (r.system_prompt ?? "").slice(0, 400) }, { role: "user", content: title }] } });
    const latency = 1500 + ((u.output_tokens * 7) % 5000);
    const next = r.kind === "division" && i === 0 ? "delegate" : last ? "finish" : i === 0 ? "tool_call" : "tool_call";
    add({ runId: r.id, kind: "llm.response", actor: "agent", summary: `${model} replied in ${(latency / 1000).toFixed(1)}s (${u.input_tokens.toLocaleString("en-KE")} in / ${u.output_tokens.toLocaleString("en-KE")} out) — ${next === "finish" ? "finish" : next === "delegate" ? `${o.divisionRoles.length - 1} delegate calls` : "1 tool call"}`, data: {
      model, step: i, finishReason: "tool_calls", inputTokens: u.input_tokens, outputTokens: u.output_tokens, latencyMs: latency, costUsd: Number(tokenCostUsd(u.input_tokens, u.output_tokens, o.pricing).toFixed(6)),
    }, sensitive: { content: next === "finish" ? "I have what I need; writing up the final result." : "Let me gather evidence first.", toolCalls: [{ name: next === "tool_call" ? "web-search__search" : next }] } }, latency);
    if (next === "delegate") {
      const members = o.divisionRoles.slice(1);
      add({ runId: r.id, kind: "decision", actor: "agent", summary: `Decided to delegate ${members.length} workstreams: ${members.map((m) => m.title).join(", ")}`, data: { decision: "delegate", tools: members.map(() => "delegate"), rationale: "Splitting the goal by role so the workstreams run in parallel." } }, 200);
      for (const k of kids) add({ runId: r.id, kind: "delegation.created", actor: "agent", summary: `Delegated '${(k.title ?? "workstream").slice(0, 120)}' to ${k.hire_title ?? k.hire_name ?? "a member"}`, data: { childRunId: k.id, hireId: k.ref_id, title: k.title } }, 300);
      for (const k of kids) {
        const kEnd = k.finished_at ? toDate(k.finished_at).getTime() : t;
        t = Math.max(t, Math.min(end - 60_000, kEnd));
        add({ runId: r.id, kind: "delegation.completed", actor: "agent", summary: `${k.hire_name ?? "Member"} delivered '${(k.title ?? "workstream").slice(0, 100)}' (${k.status})`, data: { childRunId: k.id, hireId: k.ref_id, status: k.status, resultSummary: `Completed: ${(k.title ?? "").slice(0, 200)}` }, sensitive: { result: `Completed: ${k.title}` } }, 1000);
      }
    } else if (next === "tool_call") {
      const q = title.slice(0, 60);
      add({ runId: r.id, kind: "decision", actor: "agent", summary: `Decided to search the web for '${q}'`, data: { decision: "tool_call", tools: ["web-search__search"], rationale: "I need current sources before drafting." } }, 200);
      add({ runId: r.id, kind: "tool.call", actor: "agent", summary: "Called web-search.search (low risk)", data: { connector: "web-search", action: "search", risk: "low", requiresApproval: false }, sensitive: { input: { query: q } } }, 200);
      if (failed && i === usage.length - 2) {
        add({ runId: r.id, kind: "tool.result", actor: "agent", summary: "web-scrape.scrape failed: source site rate-limited requests (HTTP 429)", data: { connector: "web-scrape", action: "scrape", ok: false, error: "HTTP 429 after 3 retries", durationMs: 9100 }, sensitive: { output: { error: "HTTP 429" } } }, 9100);
      } else {
        add({ runId: r.id, kind: "tool.result", actor: "agent", summary: `web-search.search returned 8 results in ${800 + i * 37}ms`, data: { connector: "web-search", action: "search", ok: true, durationMs: 800 + i * 37 }, sensitive: { output: { results: 8, titles: ["CBK annual report", "GSMA mobile money", "Business Daily"] } } }, 900);
      }
    } else {
      add({ runId: r.id, kind: "decision", actor: "agent", summary: failed ? `Decided to stop: sources for '${title.slice(0, 60)}' are unavailable` : `Decided to finish '${title.slice(0, 80)}'`, data: { decision: "finish", tools: ["finish"], rationale: failed ? "The main source keeps rate-limiting; reporting the blocker." : "All sections are covered with cited sources." } }, 200);
    }
  });
  if (r.ref_id && r.kind === "agent" && /relay/i.test(name) && /Escalation/i.test(title)) {
    add({ runId: r.id, kind: "tool.call", actor: "agent", summary: "Called slack.post_message (high risk) — waiting for approval", data: { connector: "slack", action: "post_message", risk: "high", requiresApproval: true }, sensitive: { input: { channel: "#care-escalations", text: "Escalation summary ready for review" } } });
    add({ runId: r.id, kind: "approval.requested", actor: "agent", summary: `${name} asked to run slack.post_message (high risk)`, data: { connector: "slack", action: "post_message", kind: "tool", reason: `${name} wants to run slack.post_message (high risk)` } });
    add({ runId: r.id, kind: "approval.decided", actor: "human", summary: `${o.ownerName} rejected slack.post_message — "Share it in the weekly report instead"`, data: { decision: "rejected", decidedBy: o.ownerUserId, connector: "slack", action: "post_message", comment: "Share it in the weekly report instead" } }, 5 * 60_000);
    add({ runId: r.id, kind: "policy.denied", actor: "agent", summary: "Did not run slack.post_message: a human rejected the action", data: { reason: "approval_rejected", connector: "slack", action: "post_message" } });
  }
  if (r.kind === "agent" && /Benchmark/i.test(title)) {
    add({ runId: r.id, kind: "policy.denied", actor: "agent", summary: "Blocked a call to gmail.send_email: the tool is not granted to this agent", data: { reason: "tool_not_granted", tool: "gmail__send_email" } });
  }
  const secs = Number(r.active_seconds ?? 0);
  const inTok = usage.reduce((a, u) => a + u.input_tokens, 0);
  const outTok = usage.reduce((a, u) => a + u.output_tokens, 0);
  const cost = usage.reduce((a, u) => a + Number(u.cost_usd), 0);
  if (!failed && r.kind === "agent") add({ runId: r.id, kind: "memory.write", actor: "agent", summary: "Saved 2 long-term memories (1 merged, 0 rejected)", data: { via: "extraction", written: 2, merged: 1, superseded: 0, rejected: 0 } });
  if (r.status === "waiting_approval") return out;
  add({ runId: r.id, kind: "run.finished", actor: "agent", summary: failed ? `Failed: ${title.slice(0, 120)} — source site rate-limited requests` : `Finished '${title.slice(0, 120)}' in ${Math.max(1, Math.round(secs / 60))} min of active work`, data: {
    status: r.status, totals: { llmCalls: usage.length, inputTokens: inTok, outputTokens: outTok, costUsd: Number(cost.toFixed(6)), activeSeconds: secs },
    ...(failed ? { error: "Source site rate-limited requests (HTTP 429) after 3 retries" } : { outputSummary: `Completed: ${title.slice(0, 200)}` }),
  } });
  return out;
}
