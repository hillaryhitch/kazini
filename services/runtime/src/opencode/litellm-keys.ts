/**
 * Optional per-run LiteLLM virtual keys: the OpenCode process never sees the master LITELLM_API_KEY.
 * POST /key/generate with the master key creates a key limited to the run's model, budget and lifetime;
 * POST /key/delete removes it afterwards. When minting fails the run is refused rather than falling back
 * to the master key.
 */
export interface VirtualKey { key: string; revoke(): Promise<void> }

export async function mintVirtualKey(o: { baseUrl: string; masterKey: string; model: string; maxBudgetUsd?: number; minutes: number; alias: string; metadata: Record<string, string>; timeoutMs?: number; fetchImpl?: typeof fetch }): Promise<VirtualKey> {
  const f = o.fetchImpl ?? fetch;
  // LiteLLM serves its admin routes at the server root; the OpenAI base URL may end in /v1.
  const root = o.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  const headers = { "content-type": "application/json", authorization: `Bearer ${o.masterKey}` };
  const res = await f(`${root}/key/generate`, {
    method: "POST", headers, signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
    body: JSON.stringify({ models: [o.model], key_alias: o.alias, duration: `${Math.max(1, Math.ceil(o.minutes))}m`, metadata: o.metadata, ...(o.maxBudgetUsd !== undefined ? { max_budget: Math.max(0.01, Math.round(o.maxBudgetUsd * 100) / 100) } : {}) }),
  });
  if (!res.ok) throw new Error(`LiteLLM refused to create a virtual key (${res.status})`);
  const body = (await res.json()) as { key?: unknown };
  if (typeof body.key !== "string" || body.key.length < 8) throw new Error("LiteLLM returned no virtual key");
  const key = body.key;
  return {
    key,
    async revoke() {
      try { await f(`${root}/key/delete`, { method: "POST", headers, body: JSON.stringify({ keys: [key] }), signal: AbortSignal.timeout(o.timeoutMs ?? 10_000) }); } catch { /* it expires on its own */ }
    },
  };
}
