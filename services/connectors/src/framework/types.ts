import type { Config } from "../config.js";
import type { HttpClient } from "../http/client.js";
import type { NetPolicy } from "../http/ssrf.js";

export type AuthType = "none" | "api_key" | "bearer" | "basic" | "oauth2" | "custom";
export type Risk = "low" | "high";
export type JsonSchema = Record<string, unknown>;

export interface AuthField {
  key: string;
  label: string;
  secret: boolean;
  /** Extension to the shared manifest: field may be omitted. */
  optional?: boolean;
}

export interface ConnectorAuth {
  type: AuthType;
  fields: AuthField[];
  /** Extension: additional credential types accepted (e.g. oauth2 connectors accept bearer). */
  accepts?: AuthType[];
  /** Extension: a credential is optional (connector works without one). */
  optional?: boolean;
}

export interface Credential {
  type: AuthType;
  data: Record<string, string>;
}

export interface SafeLogger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface ActionContext {
  /** SSRF-safe HTTP client bound to the action deadline. */
  http: HttpClient;
  /** Egress policy for non-HTTP sockets (databases, SMTP). */
  net: NetPolicy;
  /**
   * Client that may additionally reach the operator's LLM gateway (LITELLM_BASE_URL, often on a
   * private network). Only for platform-owned calls to that fixed endpoint, never for tenant URLs.
   */
  llmHttp?: HttpClient;
  credential?: Credential;
  logger: SafeLogger;
  orgId: string;
  runId?: string;
  signal: AbortSignal;
  config: Config;
}

export interface ActionMeta {
  name: string;
  description: string;
  risk: Risk;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
}

export interface ActionDefinition<I = Record<string, unknown>> {
  meta: ActionMeta;
  run(ctx: ActionContext, input: I): Promise<unknown>;
}

export interface ConnectorDefinition {
  key: string;
  name: string;
  category: string;
  /** simple-icons slug (lowercase alnum) or an emoji fallback. */
  icon: string;
  description: string;
  auth: ConnectorAuth;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  actions: Record<string, ActionDefinition<any>>;
}

/** Catalog entry, per ARCHITECTURE §10 (superset of the shared ConnectorManifest). */
export interface CatalogEntry {
  key: string;
  name: string;
  category: string;
  icon: string;
  iconType: "simple-icons" | "emoji";
  description: string;
  builtin: boolean;
  auth: ConnectorAuth;
  actions: Array<{ key: string; name: string; description: string; risk: Risk; inputSchema: JsonSchema; outputSchema?: JsonSchema }>;
}
