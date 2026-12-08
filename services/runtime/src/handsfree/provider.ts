/**
 * Which model API Freehand speaks to LiteLLM. `anthropic` posts to {base}/v1/messages, `openai-chat` to {base}/v1/chat/completions.
 * Whether LiteLLM serves Messages for the configured model could not be confirmed in the build sandbox, so this is an
 * env setting (HANDSFREE_PROVIDER). `auto` probes once per base URL: POST /v1/messages with an empty body. A gateway that serves
 * the route answers 400/401/422 (bad request); 404/405 or no answer means it does not. The probe sends no model and spends nothing.
 */
import type { Provider } from "./config.js";

const cache = new Map<string, Promise<Provider>>();

export async function probeProvider(baseUrl: string, key: string, fetchImpl: typeof fetch = fetch): Promise<Provider> {
  const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  try {
    const r = await fetchImpl(`${root}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: "{}", signal: AbortSignal.timeout(8000),
    });
    return r.status === 404 || r.status === 405 ? "openai-chat" : "anthropic";
  } catch { return "openai-chat"; }
}

export function resolveProvider(setting: "auto" | "anthropic" | "openai-chat", baseUrl: string, key: string, fetchImpl?: typeof fetch): Promise<Provider> {
  if (setting !== "auto") return Promise.resolve(setting);
  const k = baseUrl.replace(/\/+$/, "");
  let p = cache.get(k);
  if (!p) { p = probeProvider(baseUrl, key, fetchImpl); cache.set(k, p); }
  return p;
}
