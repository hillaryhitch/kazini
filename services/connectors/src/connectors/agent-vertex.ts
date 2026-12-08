import { action, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import { clip, invokeSchema, pickText, type Described } from "./lib/agent-source.js";
import { googleAccessToken } from "./lib/google-auth.js";

const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const RESOURCE = /^projects\/([a-z][a-z0-9-]{4,60})\/locations\/([a-z0-9-]{3,30})\/reasoningEngines\/(\d{1,30})$/;

function parse(resource: string) {
  const m = RESOURCE.exec(resource);
  if (!m) throw new ConnectorError("invalid_input", "resource must look like projects/<project>/locations/<location>/reasoningEngines/<id>");
  return { host: `${m[2]}-aiplatform.googleapis.com`, path: `/v1/${resource}` };
}

export default defineConnector({
  key: "agent-vertex",
  name: "Google Vertex AI Agent Engine agent",
  category: "agent-source",
  icon: "🔷",
  description: "Query an agent deployed on Vertex AI Agent Engine (reasoningEngines:query). Needs the customer's own Google service account or access token.",
  auth: {
    type: "custom",
    fields: [
      { key: "serviceAccountJson", label: "Service account key (JSON)", secret: true, optional: true },
      { key: "accessToken", label: "OAuth access token (alternative)", secret: true, optional: true },
    ],
  },
  actions: {
    describe: action<{ resource: string }>(
      { name: "Read agent", description: "GET the reasoning engine to test the credentials.", risk: "low", inputSchema: s.obj({ resource: s.str("projects/<p>/locations/<l>/reasoningEngines/<id>", { minLength: 30 }) }, ["resource"]) },
      async (ctx, i): Promise<Described> => {
        const t = parse(i.resource);
        const token = await googleAccessToken(ctx, SCOPE);
        const r = await ctx.http.request<{ displayName?: string; description?: string; updateTime?: string }>({ url: `https://${t.host}${t.path}`, headers: { authorization: `Bearer ${token}` }, serviceName: "Vertex AI", followRedirects: false });
        return { protocol: "vertex", name: r.data.displayName ?? i.resource.split("/").pop()!, description: r.data.description ?? "", skills: [], details: { updated: r.data.updateTime ?? null } };
      },
    ),
    invoke: action<{ resource: string; classMethod?: string; inputKey?: string; task: string; context?: Record<string, unknown>; timeoutMs?: number }>(
      {
        name: "Query agent", description: "reasoningEngines:query with {input: task}.", risk: "low",
        inputSchema: invokeSchema({ resource: s.str("projects/<p>/locations/<l>/reasoningEngines/<id>", { minLength: 30 }), classMethod: s.str("Method to call (default query)"), inputKey: s.str("Input key (default input)") }, ["resource"]),
      },
      async (ctx, i) => {
        const t = parse(i.resource);
        const token = await googleAccessToken(ctx, SCOPE);
        const r = await ctx.http.request<{ output?: unknown }>({
          method: "POST", url: `https://${t.host}${t.path}:query`, headers: { authorization: `Bearer ${token}` }, followRedirects: false, serviceName: "Vertex AI", timeoutMs: i.timeoutMs ?? 60_000,
          json: { classMethod: /^[A-Za-z_][A-Za-z0-9_]{0,60}$/.test(i.classMethod ?? "query") ? (i.classMethod ?? "query") : "query", input: { [i.inputKey ?? "input"]: i.task, ...(i.context && Object.keys(i.context).length ? { context: i.context } : {}) } },
        });
        const text = pickText(r.data?.output);
        if (!text.trim()) throw new ConnectorError("upstream_error", "The agent returned an empty output");
        return { text: clip(text) };
      },
    ),
  },
});
