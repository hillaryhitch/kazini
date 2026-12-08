/** Client for the connectors service (§10). Always sends the internal token; never forwards user secrets. */
import { ConnectorManifest, INTERNAL_TOKEN_HEADER } from "@kazini/shared";
import { z } from "zod";
import { AppError, unavailable } from "./errors.js";

export interface ConnectorsClient {
  list(): Promise<unknown[]>;
  get(key: string): Promise<unknown | null>;
  /** Run one connector action (used to test imported agents with their stored credential). */
  execute(input: { orgId: string; connector: string; action: string; input: Record<string, unknown>; credential?: { type: string; data: Record<string, string> } }): Promise<{ ok: boolean; output?: unknown; error?: string; code?: string }>;
  generate(input: { name: string; openapiUrl?: string; openapiSpec?: unknown }): Promise<z.infer<typeof ConnectorManifest>>;
}

export class HttpConnectorsClient implements ConnectorsClient {
  constructor(private readonly baseUrl: string, private readonly token: string, private readonly timeoutMs = 8000) {}

  private async call(path: string, init: RequestInit = {}, timeoutMs = this.timeoutMs): Promise<Response> {
    try {
      return await fetch(new URL(path, this.baseUrl.endsWith("/") ? this.baseUrl : this.baseUrl + "/"), {
        ...init,
        headers: { "content-type": "application/json", [INTERNAL_TOKEN_HEADER]: this.token, ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
    } catch {
      throw unavailable("Connectors service is unavailable", "connectors_unavailable");
    }
  }

  async list(): Promise<unknown[]> {
    const res = await this.call("connectors");
    if (!res.ok) throw unavailable(`Connectors service error (${res.status})`, "connectors_unavailable");
    const body = (await res.json()) as unknown;
    if (Array.isArray(body)) return body;
    if (body && typeof body === "object" && Array.isArray((body as { items?: unknown }).items)) return (body as { items: unknown[] }).items;
    if (body && typeof body === "object" && Array.isArray((body as { connectors?: unknown }).connectors)) return (body as { connectors: unknown[] }).connectors;
    throw unavailable("Connectors service returned an unexpected catalog", "connectors_unavailable");
  }

  async get(key: string): Promise<unknown | null> {
    const res = await this.call(`connectors/${encodeURIComponent(key)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw unavailable(`Connectors service error (${res.status})`, "connectors_unavailable");
    return res.json();
  }

  async execute(input: Parameters<ConnectorsClient["execute"]>[0]) {
    const res = await this.call("execute", { method: "POST", body: JSON.stringify(input) }, 120_000);
    try {
      const b = (await res.json()) as { ok?: boolean; output?: unknown; error?: string; code?: string };
      return { ok: b.ok === true, output: b.output, error: b.error, code: b.code };
    } catch {
      throw new AppError(502, "bad_gateway", "Connectors service returned invalid JSON");
    }
  }

  async generate(input: { name: string; openapiUrl?: string; openapiSpec?: unknown }) {
    const res = await this.call("generate", { method: "POST", body: JSON.stringify(input) }, 120_000);
    const text = await res.text();
    if (!res.ok) {
      let message = `Connector generation failed (${res.status})`;
      try {
        const j = JSON.parse(text) as { error?: { message?: string } | string };
        const m = typeof j.error === "string" ? j.error : j.error?.message;
        if (m) message = m.slice(0, 500);
      } catch { /* ignore */ }
      if (res.status >= 500) throw unavailable(message, "connectors_unavailable");
      throw new AppError(422, "generation_failed", message);
    }
    let json: unknown;
    try { json = JSON.parse(text); } catch { throw new AppError(502, "bad_gateway", "Connectors service returned invalid JSON"); }
    const candidate = json && typeof json === "object" && "manifest" in json ? (json as { manifest: unknown }).manifest : json;
    const parsed = ConnectorManifest.safeParse(candidate);
    if (!parsed.success) throw new AppError(502, "bad_gateway", "Connectors service returned an invalid manifest");
    return parsed.data;
  }
}
