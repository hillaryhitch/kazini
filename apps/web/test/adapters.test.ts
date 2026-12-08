import { adaptApproval, adaptMe, adaptWorkflow, emptyDirectory, fillDays, normalizeEvent, adaptMemory, adaptTrailEntry } from "@/lib/adapters";
import { validateCredential, credentialTypesFor } from "@/components/kz/credential-form";
import type { Connector } from "@/lib/types";

describe("api adapters", () => {
  it("maps /v1/auth/me (currentOrg, memberships.name) to the view-model", () => {
    const me = adaptMe({ user: { id: "u", email: "a@b.co", name: "A", platformAdmin: true }, memberships: [{ orgId: "o", name: "Demo", slug: "demo", kind: "internal", role: "owner" }],
      currentOrg: { id: "o", name: "Demo", slug: "demo", kind: "internal", markupPct: 0, currency: "KES", settings: {}, createdAt: "x" }, role: "owner", permissions: ["read"], csrfToken: "c" });
    expect(me.org.name).toBe("Demo");
    expect(me.memberships[0]).toMatchObject({ orgName: "Demo", orgKind: "internal" });
    expect(me.permissions).toEqual(["read"]);
  });
  it("normalises runtime event payloads for the timeline", () => {
    const node = normalizeEvent({ id: "1", runId: "r", seq: 1, type: "node_finished", at: "t", data: { name: "Scrape", status: "success", outputPreview: '{"a":1}' } });
    expect(node.data).toMatchObject({ nodeName: "Scrape", output: { a: 1 } });
    const mem = normalizeEvent({ id: "2", runId: "r", seq: 2, type: "memory_retrieved", at: "t", data: { count: 1, items: [{ id: "m", namespace: "hire/x", score: 0.9, preview: "p" }] } });
    expect(mem.data.results).toHaveLength(1);
    const res = normalizeEvent({ id: "3", runId: "r", seq: 3, type: "approval_resolved", at: "t", data: { status: "rejected" } });
    expect(res.data.decision).toBe("rejected");
  });
  it("derives publish state from versions", () => {
    const w = adaptWorkflow({ workflow: { id: "w", name: "W", status: "active", version: 2, graph: { nodes: [], edges: [] }, trigger: { type: "manual", config: {} }, createdBy: "u", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-02T00:10:00Z" },
      versions: [{ version: 2, publishedBy: "u", createdAt: "2026-11-02T00:00:00Z" }], webhook: null }, emptyDirectory());
    expect(w).toMatchObject({ publishedVersion: 2, version: 3, hasUnpublishedChanges: true });
    const draft = adaptWorkflow({ id: "w", name: "W", status: "draft", version: 0, nodeCount: 0, createdBy: "u", createdAt: "x", updatedAt: "x" }, emptyDirectory());
    expect(draft.publishedVersion).toBeNull();
  });
  it("labels workflow approval pseudo-actions", () => {
    const a = adaptApproval({ id: "a", runId: "r", action: { connector: "workflow", action: "human.approval", input: {} }, reason: "ok?", status: "pending", createdAt: "x", run: { kind: "workflow", refId: "w" } }, emptyDirectory());
    expect(a).toMatchObject({ connectorName: "Workflow", risk: "low", requestedBy: null });
  });
  it("zero-fills daily billing", () => {
    const d = fillDays("2026-11-01T10:00:00Z", "2026-11-03T10:00:00Z", [{ date: "2026-11-02", chargeKes: 5, tokenCostKes: 1, humanEquivalentKes: 9 }]);
    expect(d.map((x) => x.chargeKes)).toEqual([0, 5, 0]);
  });
  it("reads redactions from memory metadata and scope from the namespace of search hits", () => {
    const m = adaptMemory({ id: "m", namespace: "division/d1", strategy: "semantic", content: "x", score: 0.8, trust: "verified", createdAt: "t", metadata: { redactions: { phone: 1, email: 0 } } }, emptyDirectory());
    expect(m).toMatchObject({ scope: "division", scopeId: "d1", score: 0.8, partial: true, redactions: { phone: 1 } });
  });
  it("adapts trail entries and revealed content", () => {
    const e = adaptTrailEntry({ id: "t", seq: 4, runId: "r", hireId: null, kind: "tool.call", actor: "agent", summary: "s", data: {}, createdAt: "x", hasSensitive: true, sensitive: { input: 1 } });
    expect(e).toMatchObject({ seq: 4, hasSensitive: true, sensitive: { input: 1 } });
  });
});

describe("http credential binding", () => {
  const http: Connector = { key: "http", name: "HTTP Request", category: "core", description: "", actions: [], auth: { type: "none", optional: true, accepts: ["bearer", "basic", "api_key", "oauth2", "custom"],
    fields: [{ key: "allowedHosts", label: "Hosts", secret: false, optional: true }, { key: "baseUrl", label: "Base", secret: false, optional: true }] } };
  it("requires allowedHosts (or a base URL) for the http connector", () => {
    expect(credentialTypesFor(http)).toEqual(["bearer", "basic", "api_key", "oauth2"]);
    expect(validateCredential(http, "bearer", { token: "abc" })).toHaveProperty("allowedHosts");
    expect(validateCredential(http, "bearer", { token: "abc", allowedHosts: "https://api.x.com/v1" }).allowedHosts).toMatch(/isn't a hostname/);
    expect(validateCredential(http, "bearer", { token: "abc", allowedHosts: "api.x.co.ke, *.partner.com" })).toEqual({});
    expect(validateCredential(http, "bearer", { token: "abc", baseUrl: "https://api.x.co.ke" })).toEqual({});
    expect(validateCredential(http, "basic", { username: "u", allowedHosts: "api.x.com" })).toHaveProperty("password");
  });
});
