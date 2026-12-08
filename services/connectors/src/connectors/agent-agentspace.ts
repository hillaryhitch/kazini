import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import { clip, invokeSchema, type Described } from "./lib/agent-source.js";
import { googleAccessToken } from "./lib/google-auth.js";

const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
/** The Agentspace / Gemini Enterprise app (a Discovery Engine "engine"): projects/<p>/locations/<l>/collections/<c>/engines/<e> */
const ENGINE = /^projects\/([a-z][a-z0-9-]{4,60})\/locations\/(global|us|eu)\/collections\/([a-z0-9_-]{1,60})\/engines\/([A-Za-z0-9_-]{1,100})$/;
const AGENT_ID = /^[A-Za-z0-9_-]{1,100}$/;

function parse(engine: string, agentId?: string) {
  const m = ENGINE.exec(engine);
  if (!m) throw new ConnectorError("invalid_input", "engine must look like projects/<project>/locations/<global|us|eu>/collections/default_collection/engines/<engine-id>");
  if (agentId !== undefined && !AGENT_ID.test(agentId)) throw new ConnectorError("invalid_input", "agentId may only contain letters, digits, _ and -");
  const loc = m[2]!;
  return { host: loc === "global" ? "discoveryengine.googleapis.com" : `${loc}-discoveryengine.googleapis.com`, assistant: `${engine}/assistants/default_assistant` };
}

/** streamAssist answers with an array of chunks; the text is in answer.replies[].groundedContent.content.text (thoughts are skipped). */
export function assistText(data: unknown): string {
  const chunks = Array.isArray(data) ? data : [data];
  const parts: string[] = [];
  for (const ch of chunks as Array<Record<string, any>>) {
    for (const rep of ch?.answer?.replies ?? []) {
      const c = rep?.groundedContent?.content;
      if (c && typeof c.text === "string" && !c.thought) parts.push(c.text);
    }
  }
  return parts.join("");
}

export default defineConnector({
  key: "agent-agentspace",
  name: "Google Agentspace (Gemini Enterprise) agent",
  category: "agent-source",
  icon: "🔶",
  description: "Ask an assistant or agent in a Google Agentspace / Gemini Enterprise app (Discovery Engine streamAssist). Needs the customer's own Google service account or access token. Not verified against a live Agentspace tenant.",
  auth: {
    type: "custom",
    fields: [
      { key: "serviceAccountJson", label: "Service account key (JSON)", secret: true, optional: true },
      { key: "accessToken", label: "OAuth access token (alternative)", secret: true, optional: true },
    ],
  },
  actions: {
    describe: action<{ engine: string; agentId?: string }>(
      { name: "Read app", description: "GET the Agentspace app (or one of its agents) to test the credentials.", risk: "low", inputSchema: s.obj({ engine: s.str("projects/<p>/locations/<l>/collections/default_collection/engines/<id>", { minLength: 30 }), agentId: s.str("Agent id inside the app (optional)") }, ["engine"]) },
      async (ctx, i): Promise<Described> => {
        const t = parse(i.engine, i.agentId);
        const token = await googleAccessToken(ctx, SCOPE);
        const path = i.agentId ? `${t.assistant}/agents/${i.agentId}` : i.engine;
        const r = await ctx.http.request<{ displayName?: string; description?: string; name?: string }>({ url: `https://${t.host}/v1alpha/${path}`, headers: { authorization: `Bearer ${token}` }, serviceName: "Agentspace", followRedirects: false });
        return { protocol: "agentspace", name: r.data.displayName ?? (i.agentId ?? i.engine.split("/").pop()!), description: r.data.description ?? "", skills: [], details: { agent: i.agentId ?? null } };
      },
    ),
    invoke: action<{ engine: string; agentId?: string; task: string; context?: Record<string, unknown>; timeoutMs?: number }>(
      {
        name: "Ask assistant", description: "streamAssist with the task as the query text (and one agent when agentId is set).", risk: "low",
        inputSchema: invokeSchema({ engine: s.str("projects/<p>/locations/<l>/collections/default_collection/engines/<id>", { minLength: 30 }), agentId: s.str("Agent id inside the app (optional)") }, ["engine"]),
      },
      async (ctx, i) => {
        const t = parse(i.engine, i.agentId);
        const token = await googleAccessToken(ctx, SCOPE);
        const text0 = i.context && Object.keys(i.context).length ? `${i.task}\n\nContext (JSON): ${JSON.stringify(i.context)}` : i.task;
        const r = await ctx.http.request<unknown>({
          method: "POST", url: `https://${t.host}/v1alpha/${t.assistant}:streamAssist`, headers: { authorization: `Bearer ${token}` }, followRedirects: false, serviceName: "Agentspace", timeoutMs: i.timeoutMs ?? 60_000,
          json: { query: { text: text0 }, ...(i.agentId ? { agentsSpec: { agentSpecs: [{ agentId: i.agentId }] } } : {}) },
        });
        const text = assistText(r.data);
        if (!text.trim()) throw new ConnectorError("upstream_error", "The assistant returned no answer text");
        return { text: clip(text) };
      },
    ),
  },
});
