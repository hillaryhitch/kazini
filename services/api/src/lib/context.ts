import type { Permission, Role } from "@kazini/shared";
import type { AppConfig } from "../config.js";
import type { Database } from "../db/client.js";
import type { Enqueuer } from "./queue.js";
import type { ConnectorsClient } from "./connectors.js";
import type { Vault } from "./vault.js";
import type { Embedder } from "./embeddings.js";
import type { PricingConfig } from "@kazini/shared";

export interface AppServices {
  config: AppConfig;
  database: Database;
  enqueuer: Enqueuer;
  connectors: ConnectorsClient;
  vault: Vault;
  pricing: PricingConfig;
  embedder: Embedder;
}

export interface AuthContext {
  sessionId: string;
  userId: string;
  email: string;
  name: string;
  platformAdmin: boolean;
  orgId: string | null;
  role: Role | null;
  csrfHash: string;
}

/** An authenticated request that has a current org and role. */
export interface OrgAuth extends AuthContext { orgId: string; role: Role }

export interface AuditInfo {
  orgId?: string | null;
  userId?: string | null;
  hireId?: string | null;
  targetType?: string;
  targetId?: string;
  data?: Record<string, unknown>;
  /** The handler already wrote its own audit row (or the request failed softly, e.g. an SSO redirect). */
  skip?: boolean;
}

declare module "fastify" {
  interface FastifyInstance {
    kz: AppServices;
    /** Every registered /v1 route with its declared access rule (used by the security sweep test). */
    routeTable: Array<{ method: string; url: string; permission?: string; public?: boolean; platformAdmin?: boolean; csrf?: boolean }>;
  }
  interface FastifyRequest {
    auth: AuthContext | null;
    audit: AuditInfo | null;
  }
  interface FastifyContextConfig {
    /** Required for every /v1 route that is not public. 'authenticated' = any signed-in user. */
    permission?: Permission | "authenticated";
    /** Route id used as the audit action, e.g. "hires.create". */
    action?: string;
    public?: boolean;
    /** Set false to skip CSRF on a non-GET route (login, webhooks, invitation acceptance). */
    csrf?: boolean;
    platformAdmin?: boolean;
    /** Internal (service-to-service) route. */
    internal?: boolean;
  }
}
