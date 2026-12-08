import { randomUUID } from "node:crypto";
import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { boundAuthHeaders, clip, invokeSchema, parseUrl, pickText, sleep, type Described } from "./lib/agent-source.js";
import { ALLOWED_HOSTS_FIELD } from "./lib/db.js";

interface Card { name?: string; description?: string; url?: string; version?: string; skills?: Array<{ id?: string; name?: string; description?: string }>; capabilities?: Record<string, unknown> }
type Part = { kind?: string; text?: string };
interface Msg { parts?: Part[] }
interface A2aResult { id?: string; kind?: string; status?: { state?: string; message?: Msg }; artifacts?: Array<{ parts?: Part[] }>; parts?: Part[] }

const TERMINAL = new Set(["completed", "failed", "canceled", "rejected"]);
const textOf = (parts?: Part[]) => (parts ?? []).filter((p) => typeof p.text === "string").map((p) => p.text).join("\n");

async function fetchCard(ctx: ActionContext, cardUrl: string): Promise<{ card: Card; url: URL }> {
  const u = parseUrl(cardUrl, "cardUrl");
  const a = boundAuthHeaders(ctx, u);
  const r = await ctx.http.request<Card>({ url: u, headers: a.headers, sensitiveHeaders: a.sensitive, serviceName: "A2A agent card", followRedirects: !a.sensitive.length, responseType: "json" });
  if (!r.data || typeof r.data !== "object" || !r.data.name) throw new ConnectorError("upstream_error", "That URL did not return an A2A agent card (no name)");
  return { card: r.data, url: u };
}

export default defineConnector({
  key: "agent-a2a",
  name: "Agent2Agent (A2A) agent",
  category: "agent-source",
  icon: "🤝",
  description: "Call a remote agent that publishes an A2A agent card (JSON-RPC message/send). Used for imported agents.",
  auth: {
    type: "custom",
    optional: true,
    fields: [
      { key: "token", label: "Bearer token (if the agent needs one)", secret: true, optional: true },
      { key: "headerName", label: "Header for the token (default Authorization: Bearer)", secret: false, optional: true },
      ALLOWED_HOSTS_FIELD,
    ],
  },
  actions: {
    describe: action<{ cardUrl: string }>(
      { name: "Read agent card", description: "Fetch and summarise the agent card (test connection).", risk: "low", inputSchema: s.obj({ cardUrl: s.str("Agent card URL, e.g. https://host/.well-known/agent-card.json", { minLength: 8 }) }, ["cardUrl"]) },
      async (ctx, i): Promise<Described> => {
        const { card } = await fetchCard(ctx, i.cardUrl);
        return {
          protocol: "a2a", name: String(card.name), description: String(card.description ?? ""),
          skills: (card.skills ?? []).map((k) => k.name ?? k.id ?? "").filter(Boolean).slice(0, 20),
          details: { endpoint: card.url ?? null, version: card.version ?? null, streaming: Boolean(card.capabilities?.streaming) },
        };
      },
    ),
    invoke: action<{ cardUrl: string; task: string; context?: Record<string, unknown>; timeoutMs?: number }>(
      { name: "Send task", description: "Send a task with message/send and wait for the result.", risk: "low", inputSchema: invokeSchema({ cardUrl: s.str("Agent card URL", { minLength: 8 }) }, ["cardUrl"]) },
      async (ctx, i) => {
        const { card, url } = await fetchCard(ctx, i.cardUrl);
        const endpoint = parseUrl(card.url ?? i.cardUrl, "card.url");
        const a = boundAuthHeaders(ctx, endpoint);
        const timeoutMs = i.timeoutMs ?? 60_000;
        const deadline = Date.now() + timeoutMs;
        const rpc = async (method: string, params: unknown) => {
          const r = await ctx.http.request<{ result?: A2aResult; error?: { code?: number; message?: string } }>({
            method: "POST", url: endpoint, headers: a.headers, sensitiveHeaders: a.sensitive, followRedirects: false, serviceName: "A2A agent", timeoutMs: Math.max(1000, deadline - Date.now()),
            json: { jsonrpc: "2.0", id: randomUUID(), method, params },
          });
          if (r.data?.error) throw new ConnectorError("upstream_error", `A2A agent error ${r.data.error.code ?? ""}: ${String(r.data.error.message ?? "failed").slice(0, 300)}`);
          if (!r.data?.result) throw new ConnectorError("upstream_error", "A2A agent returned no result");
          return r.data.result;
        };
        const parts: Part[] = [{ kind: "text", text: i.task }];
        if (i.context && Object.keys(i.context).length) parts.push({ kind: "text", text: `Context: ${JSON.stringify(i.context).slice(0, 20_000)}` });
        let res = await rpc("message/send", { message: { role: "user", parts, messageId: randomUUID(), kind: "message" } });
        while (res.kind === "task" && res.status?.state && !TERMINAL.has(res.status.state) && res.status.state !== "input-required" && res.status.state !== "auth-required") {
          if (Date.now() > deadline) throw new ConnectorError("timeout", "A2A agent did not finish in time");
          await sleep(500);
          res = await rpc("tasks/get", { id: res.id });
        }
        const state = res.status?.state;
        if (state === "failed" || state === "rejected" || state === "canceled") throw new ConnectorError("upstream_error", `A2A task ${state}: ${textOf(res.status?.message?.parts).slice(0, 300)}`);
        const text = textOf(res.parts) || (res.artifacts ?? []).map((x) => textOf(x.parts)).filter(Boolean).join("\n") || textOf(res.status?.message?.parts) || pickText(res);
        return { text: clip(text), state: state ?? "completed", needsInput: state === "input-required" || state === "auth-required", source: url.host };
      },
    ),
  },
});
