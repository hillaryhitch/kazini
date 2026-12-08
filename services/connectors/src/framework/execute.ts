/**
 * POST /execute core: resolve connector, enforce credential type, validate input, run with a
 * deadline, shape and scrub the output, map every failure to a safe {ok:false,error}.
 */
import { ConnectorManifest, type ExecuteRequest } from "@kazini/shared";
import type { Config } from "../config.js";
import type { HttpClient } from "../http/client.js";
import type { NetPolicy } from "../http/ssrf.js";
import { connectorFromManifest } from "./declarative.js";
import { credentialSecrets } from "./define.js";
import { ConnectorError, isConnectorError, type ConnectorErrorCode } from "./errors.js";
import { makeSafeLogger, scrubString, type BaseLogger } from "./redact.js";
import type { Registry } from "./registry.js";
import type { ActionContext, ConnectorDefinition, Credential } from "./types.js";
import { validateInput } from "./validation.js";

export interface ExecuteDeps {
  registry: Registry;
  http: HttpClient;
  /** HTTP client whose egress policy also trusts the LLM gateway host (see ActionContext.llmHttp). */
  llmHttp?: HttpClient;
  net: NetPolicy;
  config: Config;
  logger: BaseLogger;
}

export interface ExecuteResult {
  ok: boolean;
  output?: unknown;
  error?: string;
  /** Extension: machine-readable error code. */
  code?: ConnectorErrorCode;
  /** Extension: the action's risk level (callers must still enforce approvals themselves). */
  risk?: "low" | "high";
  durationMs?: number;
}

export function checkCredential(def: ConnectorDefinition, cred: Credential | undefined): Credential | undefined {
  const auth = def.auth;
  if (auth.type === "none" && !auth.accepts?.length) return undefined; // never hand secrets to a connector that needs none
  if (!cred || cred.type === "none") {
    if (auth.type === "none" || auth.optional) return undefined;
    throw new ConnectorError("credential_missing", `Connector ${def.key} requires a ${auth.type} credential`);
  }
  const accepted = new Set([auth.type, ...(auth.accepts ?? [])]);
  if (auth.type === "oauth2") accepted.add("bearer");
  if (!accepted.has(cred.type)) {
    throw new ConnectorError(
      "credential_mismatch",
      `Connector ${def.key} expects a ${[...accepted].filter((t) => t !== "none").join(" or ")} credential, got ${cred.type}`,
    );
  }
  if (cred.type === auth.type) {
    const missing = auth.fields.filter((f) => !f.optional && !(cred.data[f.key] ?? "").trim()).map((f) => f.key);
    if (missing.length) throw new ConnectorError("credential_missing", `Credential is missing field(s): ${missing.join(", ")}`);
  }
  return cred;
}

/** Credential values to scrub: everything except fields the connector declares non-secret (URLs, usernames, ids). */
function secretValues(def: ConnectorDefinition, cred: Credential | undefined): string[] {
  if (!cred) return [];
  const publicKeys = new Set(def.auth.fields.filter((f) => !f.secret).map((f) => f.key));
  return Object.entries(cred.data)
    .filter(([k, v]) => !publicKeys.has(k) && typeof v === "string" && v.length >= 6)
    .map(([, v]) => v);
}

function resolveConnector(req: ExecuteRequest, registry: Registry): { def: ConnectorDefinition; custom: boolean } {
  if (req.manifest) {
    const m = ConnectorManifest.parse(req.manifest);
    if (m.key !== req.connector) throw new ConnectorError("invalid_request", "manifest.key must equal connector");
    if (registry.has(m.key)) throw new ConnectorError("invalid_request", `Manifest key ${m.key} collides with a built-in connector`);
    return { def: connectorFromManifest(m), custom: true };
  }
  const def = registry.get(req.connector);
  if (!def) throw new ConnectorError("not_found", `Unknown connector ${req.connector}`);
  return { def, custom: false };
}

function serializeOutput(output: unknown, secrets: string[], maxBytes: number): unknown {
  if (output === undefined) return null;
  let json: string;
  try {
    json = JSON.stringify(output, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : Buffer.isBuffer(v) ? v.toString("base64") : v));
  } catch {
    throw new ConnectorError("internal", "Action produced a non-serializable output");
  }
  if (json === undefined) return null;
  if (Buffer.byteLength(json) > maxBytes) throw new ConnectorError("response_too_large", `Action output exceeds ${maxBytes} bytes`);
  const scrubbed = scrubString(json, secrets);
  return JSON.parse(scrubbed);
}

export async function executeAction(req: ExecuteRequest, deps: ExecuteDeps): Promise<ExecuteResult> {
  const started = Date.now();
  // Until the connector is known, treat every credential value as secret.
  let secrets = credentialSecrets(req.credential as Credential | undefined);
  const log = makeSafeLogger(deps.logger, secrets, { orgId: req.orgId, runId: req.runId, connector: req.connector, action: req.action });
  let risk: "low" | "high" | undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new ConnectorError("timeout", "Action deadline exceeded")), deps.config.actionTimeoutMs);
  try {
    const { def, custom } = resolveConnector(req, deps.registry);
    const act = def.actions[req.action];
    if (!act) throw new ConnectorError("not_found", `Unknown action ${req.connector}.${req.action}`);
    risk = act.meta.risk;
    secrets = secretValues(def, req.credential as Credential | undefined);
    const credential = checkCredential(def, req.credential as Credential | undefined);
    const input = validateInput(act.meta.inputSchema, req.input, { custom });
    const ctx: ActionContext = {
      http: deps.http.withSignal(controller.signal),
      llmHttp: deps.llmHttp?.withSignal(controller.signal),
      net: deps.net,
      credential,
      logger: log,
      orgId: req.orgId,
      runId: req.runId,
      signal: controller.signal,
      config: deps.config,
    };
    const deadline = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    const output = await Promise.race([act.run(ctx, input), deadline]);
    const shaped = serializeOutput(output, secrets, deps.config.maxOutputBytes);
    log.info("action ok", { ms: Date.now() - started });
    return { ok: true, output: shaped, risk, durationMs: Date.now() - started };
  } catch (e) {
    let code: ConnectorErrorCode = "internal";
    let message = "Connector action failed";
    if (isConnectorError(e)) {
      code = e.code;
      message = e.message;
    } else if ((e as { name?: string })?.name === "ZodError") {
      code = "invalid_request";
      message = "Invalid connector manifest";
    } else {
      log.error("action crashed", { err: (e as Error)?.message, name: (e as Error)?.name });
    }
    message = scrubString(message, secrets);
    log.warn("action failed", { code, ms: Date.now() - started });
    return { ok: false, error: message, code, risk, durationMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}
