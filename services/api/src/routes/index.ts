import type { FastifyInstance } from "fastify";
import { healthRoutes } from "./health.js";
import { authRoutes } from "./auth.js";
import { orgRoutes } from "./orgs.js";
import { catalogAndHireRoutes } from "./catalog-hires.js";
import { agentImportRoutes } from "./agent-import.js";
import { divisionAndRunRoutes } from "./divisions-runs.js";
import { workflowRoutes } from "./workflows.js";
import { connectorAndCredentialRoutes } from "./connectors-credentials.js";
import { connectionRoutes } from "./connections.js";
import { billingRoutes } from "./billing.js";
import { memoryRoutes } from "./memory.js";
import { internalRoutes } from "./internal.js";
import { trailRoutes } from "./trail.js";
import { ssoRoutes, type SsoRouteOptions } from "./sso.js";
import { hireRequestRoutes } from "./hire-requests.js";
import { artifactRoutes } from "./artifacts.js";
import { gatewayRoutes } from "./gateway.js";
import { gatewayKeyRoutes } from "./gateway-keys.js";
import { deviceRoutes } from "./devices.js";
import { notificationRoutes } from "./notifications.js";

export async function registerRoutes(app: FastifyInstance, opts: { sso?: SsoRouteOptions } = {}) {
  // Registered directly on the root instance so the global auth/audit hooks apply.
  for (const r of [healthRoutes, authRoutes, orgRoutes, catalogAndHireRoutes, agentImportRoutes, divisionAndRunRoutes, workflowRoutes,
    connectorAndCredentialRoutes, connectionRoutes, billingRoutes, memoryRoutes, trailRoutes, internalRoutes]) {
    await r(app);
  }
  await ssoRoutes(app, opts.sso);
  await hireRequestRoutes(app);
  await artifactRoutes(app);
  await gatewayRoutes(app);
  await gatewayKeyRoutes(app);
  await deviceRoutes(app);
  await notificationRoutes(app);
}
