import { action, credOptional, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { clip, invokeSchema, parseUrl, sleep, type Described } from "./lib/agent-source.js";
import { credentialHosts, hostAllowed } from "./http.js";

const DEFAULT_DIRECTLINE = "https://directline.botframework.com";
const TOKEN_HOSTS = ["*.powerplatform.com", "*.powerplatformusercontent.com", "*.microsoft.com"];

interface Activity { type?: string; text?: string; from?: { id?: string; role?: string }; attachments?: unknown[] }

function directLineBase(ctx: ActionContext): string {
  const raw = credOptional(ctx, "directLineBase") ?? DEFAULT_DIRECTLINE;
  const u = parseUrl(raw, "directLineBase");
  if (u.protocol !== "https:" || !/(^|\.)directline\.botframework\.com$/.test(u.hostname)) throw new ConnectorError("blocked", "directLineBase must be a directline.botframework.com host");
  return u.origin;
}

/** A Direct Line token: from the agent's token endpoint (Copilot Studio channel settings) or the Direct Line secret itself. */
async function directLineToken(ctx: ActionContext, tokenEndpoint?: string): Promise<string> {
  const secret = credOptional(ctx, "directLineSecret");
  const endpoint = tokenEndpoint ?? credOptional(ctx, "tokenEndpoint");
  if (secret) return secret;
  if (!endpoint) throw new ConnectorError("credential_missing", 'Credential needs "tokenEndpoint" (from Copilot Studio, Channels) or "directLineSecret"');
  const u = parseUrl(endpoint, "tokenEndpoint");
  const allowed = [...TOKEN_HOSTS, ...credentialHosts(ctx.credential?.data ?? {})];
  if (u.protocol !== "https:" || !hostAllowed(u.hostname, allowed)) throw new ConnectorError("blocked", "tokenEndpoint must be an https Power Platform address (or listed in allowedHosts)");
  const r = await ctx.http.request<{ token?: string }>({ url: u, serviceName: "Copilot Studio token endpoint", followRedirects: false });
  if (!r.data?.token) throw new ConnectorError("upstream_error", "The token endpoint returned no token");
  return r.data.token;
}

export default defineConnector({
  key: "agent-copilot-studio",
  name: "Microsoft Copilot Studio agent",
  category: "agent-source",
  icon: "🪟",
  description: "Talk to a Copilot Studio agent through Direct Line. Needs the customer's own token endpoint or Direct Line secret.",
  auth: {
    type: "custom",
    fields: [
      { key: "tokenEndpoint", label: "Token endpoint (Copilot Studio, Channels, Mobile app)", secret: false, optional: true },
      { key: "directLineSecret", label: "Direct Line secret (alternative to the token endpoint)", secret: true, optional: true },
      { key: "directLineBase", label: "Direct Line base (default https://directline.botframework.com)", secret: false, optional: true },
    ],
  },
  actions: {
    describe: action<Record<string, never>>(
      { name: "Start conversation", description: "Obtain a token and open a conversation to test the connection.", risk: "low", inputSchema: s.obj({}) },
      async (ctx): Promise<Described> => {
        const base = directLineBase(ctx);
        const token = await directLineToken(ctx);
        const r = await ctx.http.request<{ conversationId?: string }>({ method: "POST", url: `${base}/v3/directline/conversations`, headers: { authorization: `Bearer ${token}` }, serviceName: "Direct Line", followRedirects: false });
        if (!r.data?.conversationId) throw new ConnectorError("upstream_error", "Direct Line did not start a conversation");
        return { protocol: "copilot-studio", name: "Copilot Studio agent", description: "Direct Line conversation opened", skills: [], details: { directLine: new URL(base).host } };
      },
    ),
    invoke: action<{ task: string; context?: Record<string, unknown>; timeoutMs?: number }>(
      { name: "Send message", description: "Start a conversation, send the task and collect the bot's replies.", risk: "low", inputSchema: invokeSchema() },
      async (ctx, i) => {
        const base = directLineBase(ctx);
        const timeoutMs = i.timeoutMs ?? 60_000;
        const deadline = Date.now() + timeoutMs;
        const token = await directLineToken(ctx);
        const headers = { authorization: `Bearer ${token}` };
        const conv = await ctx.http.request<{ conversationId?: string; token?: string }>({ method: "POST", url: `${base}/v3/directline/conversations`, headers, serviceName: "Direct Line", followRedirects: false });
        const id = conv.data?.conversationId;
        if (!id || !/^[A-Za-z0-9_-]{4,128}$/.test(id)) throw new ConnectorError("upstream_error", "Direct Line did not start a conversation");
        const h2 = { authorization: `Bearer ${conv.data.token ?? token}` };
        const url = `${base}/v3/directline/conversations/${id}`;
        await ctx.http.request({ method: "POST", url: `${url}/activities`, headers: h2, serviceName: "Direct Line", followRedirects: false, json: { type: "message", from: { id: "kazini-user" }, text: i.task, ...(i.context && Object.keys(i.context).length ? { channelData: { context: i.context } } : {}) } });
        let watermark = "";
        const replies: string[] = [];
        let idle = 0;
        while (Date.now() < deadline) {
          await sleep(700);
          const a = await ctx.http.request<{ activities?: Activity[]; watermark?: string }>({ url: `${url}/activities`, query: watermark ? { watermark } : undefined, headers: h2, serviceName: "Direct Line", followRedirects: false });
          watermark = a.data?.watermark ?? watermark;
          const fresh = (a.data?.activities ?? []).filter((x) => x.type === "message" && x.from?.id !== "kazini-user" && x.from?.role !== "user" && typeof x.text === "string" && x.text.trim());
          for (const m of fresh) replies.push(m.text!.trim());
          if (replies.length) {
            idle = fresh.length ? 0 : idle + 1;
            if (idle >= 1) break; // a quiet poll after the first reply: the bot has finished
          }
        }
        if (!replies.length) throw new ConnectorError("timeout", "The Copilot Studio agent did not reply in time");
        return { text: clip(replies.join("\n\n")), conversationId: id };
      },
    ),
  },
});
