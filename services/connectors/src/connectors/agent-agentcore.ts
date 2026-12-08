import { randomUUID } from "node:crypto";
import { action, credField, credOptional, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { clip, invokeSchema, parseSse, pickText, type Described } from "./lib/agent-source.js";
import { signV4 } from "./lib/sigv4.js";

const ARN = /^arn:aws:bedrock-agentcore:([a-z0-9-]+):(\d{12}):runtime\/([A-Za-z0-9_-]{1,100})$/;

function parseArn(arn: string) {
  const m = ARN.exec(arn);
  if (!m) throw new ConnectorError("invalid_input", "agentRuntimeArn must look like arn:aws:bedrock-agentcore:<region>:<account>:runtime/<id>");
  return { region: m[1]!, id: m[3]! };
}

function creds(ctx: ActionContext) {
  return { accessKeyId: credField(ctx, "accessKeyId"), secretAccessKey: credField(ctx, "secretAccessKey"), sessionToken: credOptional(ctx, "sessionToken") };
}

export default defineConnector({
  key: "agent-agentcore",
  name: "AWS Bedrock AgentCore agent",
  category: "agent-source",
  icon: "☁️",
  description: "Invoke an agent hosted on Amazon Bedrock AgentCore Runtime (InvokeAgentRuntime, SigV4). Needs the customer's own AWS credentials.",
  auth: {
    type: "custom",
    fields: [
      { key: "accessKeyId", label: "AWS access key id", secret: false },
      { key: "secretAccessKey", label: "AWS secret access key", secret: true },
      { key: "sessionToken", label: "Session token (temporary credentials)", secret: true, optional: true },
    ],
  },
  actions: {
    describe: action<{ agentRuntimeArn: string }>(
      { name: "Read runtime", description: "GetAgentRuntime to test the credentials and show the runtime.", risk: "low", inputSchema: s.obj({ agentRuntimeArn: s.str("Agent runtime ARN", { minLength: 20 }) }, ["agentRuntimeArn"]) },
      async (ctx, i): Promise<Described> => {
        const { region, id } = parseArn(i.agentRuntimeArn);
        const host = `bedrock-agentcore-control.${region}.amazonaws.com`;
        const path = `/runtimes/${id}/`;
        const headers = signV4({ method: "GET", host, path, service: "bedrock-agentcore", region, creds: creds(ctx) });
        const r = await ctx.http.request<{ agentRuntimeName?: string; description?: string; status?: string; agentRuntimeVersion?: string }>({ url: `https://${host}${path}`, headers, serviceName: "AgentCore", followRedirects: false });
        return { protocol: "agentcore", name: r.data.agentRuntimeName ?? id, description: r.data.description ?? "", skills: [], details: { status: r.data.status ?? null, version: r.data.agentRuntimeVersion ?? null, region } };
      },
    ),
    invoke: action<{ agentRuntimeArn: string; qualifier?: string; payloadKey?: string; sessionId?: string; task: string; context?: Record<string, unknown>; timeoutMs?: number }>(
      {
        name: "Invoke runtime", description: "InvokeAgentRuntime with {prompt: task}.", risk: "low",
        inputSchema: invokeSchema({ agentRuntimeArn: s.str("Agent runtime ARN", { minLength: 20 }), qualifier: s.str("Endpoint qualifier (default DEFAULT)"), payloadKey: s.str("JSON key the agent reads the task from (default prompt)"), sessionId: s.str("Session id (33+ chars); generated when omitted") }, ["agentRuntimeArn"]),
      },
      async (ctx, i) => {
        const { region } = parseArn(i.agentRuntimeArn);
        const host = `bedrock-agentcore.${region}.amazonaws.com`;
        const path = `/runtimes/${encodeURIComponent(i.agentRuntimeArn)}/invocations`;
        const query = { qualifier: /^[A-Za-z0-9_-]{1,64}$/.test(i.qualifier ?? "DEFAULT") ? (i.qualifier ?? "DEFAULT") : "DEFAULT" };
        const sessionId = i.sessionId && i.sessionId.length >= 33 ? i.sessionId : `kz-${randomUUID()}-${randomUUID()}`.slice(0, 64);
        const body = JSON.stringify({ [i.payloadKey ?? "prompt"]: i.task, ...(i.context && Object.keys(i.context).length ? { context: i.context } : {}) });
        const extra = { "content-type": "application/json", accept: "application/json, text/event-stream", "x-amzn-bedrock-agentcore-runtime-session-id": sessionId };
        // Non-S3 SigV4 encodes the already-encoded path a second time in the canonical request.
        const signed = signV4({ method: "POST", host, path, canonicalPath: path.replace(/%/g, "%25"), query, headers: extra, body, service: "bedrock-agentcore", region, creds: creds(ctx) });
        const r = await ctx.http.request<string>({
          method: "POST", url: `https://${host}${path}`, query, headers: { ...extra, ...signed }, body, followRedirects: false, serviceName: "AgentCore", timeoutMs: i.timeoutMs ?? 60_000, responseType: "text",
        });
        const raw = r.text();
        const ct = r.headers["content-type"] ?? "";
        let text: string;
        if (ct.includes("text/event-stream")) text = parseSse(raw).map((e) => pickText(e)).filter(Boolean).join("");
        else if (ct.includes("json")) text = pickText(JSON.parse(raw));
        else text = raw;
        if (!text.trim()) throw new ConnectorError("upstream_error", "The runtime returned an empty response");
        return { text: clip(text), sessionId };
      },
    ),
  },
});
