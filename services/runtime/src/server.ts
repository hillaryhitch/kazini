import { createServer, type Server } from "node:http";
import type { Metrics } from "./metrics.js";

export interface HealthProbe {
  (): Promise<Record<string, unknown> & { ok: boolean }>;
}

/** Health/metrics only; binds to the configured port. No request bodies are read. */
export function startHttpServer(port: number, metrics: Metrics, health: HealthProbe, host = process.env.RUNTIME_HOST || "0.0.0.0"): Server {
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "GET") return send(405, { error: { code: "method_not_allowed", message: "GET only" } });
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/healthz") {
      try {
        const h = await health();
        return send(h.ok ? 200 : 503, h);
      } catch (err) {
        return send(503, { ok: false, error: (err as Error).message });
      }
    }
    if (path === "/metrics") return send(200, metrics.snapshot());
    return send(404, { error: { code: "not_found", message: "not found" } });
  });
  server.requestTimeout = 5_000;
  server.headersTimeout = 5_000;
  server.listen(port, host);
  return server;
}
