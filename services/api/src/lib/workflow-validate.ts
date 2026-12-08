import { and, eq, inArray } from "drizzle-orm";
import { WorkflowGraph, type WorkflowGraph as WorkflowGraphT } from "@kazini/shared";
import type { Tx } from "../db/client.js";
import { credentials, divisions, hires, type TriggerSpec } from "../db/schema.js";
import { AppError, validationError } from "./errors.js";

export function parseGraph(graph: unknown): WorkflowGraphT {
  const r = WorkflowGraph.safeParse(graph);
  if (!r.success) throw validationError(r.error, "graph");
  const issues = r.data.nodes.flatMap(nodeConfigIssues);
  if (issues.length) throw new AppError(400, "validation_error", "Some step settings are not allowed", { issues: issues.slice(0, 20).map((message) => ({ path: "graph", message })) });
  return r.data;
}

// Secrets live in the vault. A step may point at a connection but never carry a credential value.
const SECRET_KEY = /^(password|passwd|secret|token|apikey|api_key|accesstoken|access_token|authorization|privatekey|private_key|clientsecret|client_secret|connectionstring|connection_string)$/i;
const CRON_FIELD = /^(\*|\d{1,2}|\d{1,2}-\d{1,2}|\*\/\d{1,2}|\d{1,2}(,\d{1,2})+|\d{1,2}-\d{1,2}\/\d{1,2})$/;
const IF_OPERATORS = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "contains", "exists"]);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Value checks on one step's settings (what the node settings panel can produce). These reject unsafe or out-of-range
 * values on every save, not just at publish. Missing required settings are publish-time issues (publishIssues).
 */
export function nodeConfigIssues(n: WorkflowGraphT["nodes"][number]): string[] {
  const out: string[] = [];
  const c = (n.config ?? {}) as Record<string, unknown>;
  const bad = (m: string) => out.push(`step "${n.name}": ${m}`);
  for (const k of Object.keys(c)) if (SECRET_KEY.test(k)) bad(`"${k}" looks like a secret. Connect the app instead; credentials are kept in the vault, never in a workflow`);
  if (isObj(c.input)) for (const k of Object.keys(c.input)) if (SECRET_KEY.test(k)) bad(`input "${k}" looks like a secret. Connect the app instead`);
  const str = (k: string, max: number) => { if (c[k] !== undefined && c[k] !== null && (typeof c[k] !== "string" || (c[k] as string).length > max)) bad(`${k} must be text of at most ${max} characters`); };
  const int = (k: string, min: number, max: number) => { const v = c[k]; if (v !== undefined && v !== null && v !== "" && (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max)) bad(`${k} must be a whole number from ${min} to ${max}`); };
  switch (n.type) {
    case "trigger.schedule": {
      str("cron", 100); str("timezone", 60);
      if (typeof c.cron === "string" && c.cron.trim()) {
        const f = c.cron.trim().split(/\s+/);
        if (f.length !== 5 || !f.every((x) => CRON_FIELD.test(x))) bad("cron must be five fields such as 0 7 * * 1-5");
      }
      if (typeof c.timezone === "string" && c.timezone) { try { new Intl.DateTimeFormat("en", { timeZone: c.timezone }); } catch { bad("timezone is not a known time zone"); } }
      break;
    }
    case "trigger.email": str("fromContains", 200); str("subjectContains", 200); break;
    case "trigger.manual": {
      if (c.inputs !== undefined) {
        if (!Array.isArray(c.inputs) || c.inputs.length > 20) { bad("inputs must be a list of at most 20 fields"); break; }
        const seen = new Set<string>();
        for (const i of c.inputs) {
          if (!isObj(i) || typeof i.key !== "string" || !/^[a-z][a-zA-Z0-9_]{0,39}$/.test(i.key)) { bad("each input needs a name that starts with a lowercase letter (letters, digits, underscore)"); continue; }
          if (seen.has(i.key)) bad(`input "${i.key}" appears twice`);
          seen.add(i.key);
          if (i.label !== undefined && (typeof i.label !== "string" || i.label.length > 80)) bad(`input "${i.key}" label is too long`);
          if (i.type !== undefined && !["text", "number", "boolean"].includes(String(i.type))) bad(`input "${i.key}" type must be text, number or boolean`);
        }
      }
      break;
    }
    case "ai.agent":
      str("prompt", 20_000); int("maxMinutes", 1, 240);
      if (c.passInput !== undefined && typeof c.passInput !== "boolean") bad("passInput must be true or false");
      if (c.templateId !== undefined && c.templateId !== "" && (typeof c.templateId !== "string" || !/^[0-9a-f-]{36}$/i.test(c.templateId))) bad("templateId is not a valid id");
      break;
    case "ai.division": str("goal", 20_000); break;
    case "connector.action": str("connector", 80); str("action", 80); if (c.input !== undefined && !isObj(c.input)) bad("input must be an object"); break;
    case "logic.if": {
      const cond = c.condition;
      if (isObj(cond)) { if (cond.operator !== undefined && !IF_OPERATORS.has(String(cond.operator))) bad("condition operator is not allowed"); for (const k of ["left", "right"]) if (cond[k] !== undefined && typeof cond[k] !== "string") bad(`condition ${k} must be text`); }
      break;
    }
    case "human.approval": str("message", 2000); int("timeoutHours", 1, 168); if (c.approvers !== undefined && !["manager", "admin", "owner"].includes(String(c.approvers))) bad("approvers must be manager, admin or owner"); break;
    case "code.js": str("code", 20_000); int("timeoutMs", 100, 30_000); break;
    default:
  }
  return out;
}

/**
 * Structural checks beyond the zod schema, required to publish:
 * exactly one trigger, no incoming edges into the trigger, acyclic except loop-back edges into a
 * logic.loop node, every node reachable from the trigger, required config present.
 */
export function publishIssues(g: WorkflowGraphT): string[] {
  const issues: string[] = [];
  const triggers = g.nodes.filter((n) => n.type.startsWith("trigger."));
  if (triggers.length !== 1) issues.push("a published workflow needs exactly one trigger node");
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const out = new Map<string, string[]>();
  for (const e of g.edges) out.set(e.source, [...(out.get(e.source) ?? []), e.target]);
  const reach = (from: string) => {
    const seen = new Set<string>([from]); const st = [from];
    while (st.length) for (const nx of out.get(st.pop()!) ?? []) if (!seen.has(nx)) { seen.add(nx); st.push(nx); }
    return seen;
  };
  const trigger = triggers[0];
  if (trigger && g.edges.some((e) => e.target === trigger.id)) issues.push("the trigger node cannot have incoming edges");

  // Remove loop-back edges (edges into a logic.loop node from inside its own body), then require a DAG.
  const loopBody = new Map<string, Set<string>>();
  for (const n of g.nodes) if (n.type === "logic.loop") loopBody.set(n.id, reach(n.id));
  const dagEdges = g.edges.filter((e) => !(byId.get(e.target)?.type === "logic.loop" && loopBody.get(e.target)?.has(e.source) && e.source !== e.target));
  const indeg = new Map(g.nodes.map((n) => [n.id, 0]));
  for (const e of dagEdges) indeg.set(e.target, (indeg.get(e.target) ?? 0) + 1);
  const q = [...indeg].filter(([, d]) => d === 0).map(([id]) => id);
  let visited = 0;
  const dagOut = new Map<string, string[]>();
  for (const e of dagEdges) dagOut.set(e.source, [...(dagOut.get(e.source) ?? []), e.target]);
  while (q.length) {
    const id = q.shift()!; visited++;
    for (const nx of dagOut.get(id) ?? []) { indeg.set(nx, indeg.get(nx)! - 1); if (indeg.get(nx) === 0) q.push(nx); }
  }
  if (visited !== g.nodes.length) issues.push("the graph contains a cycle (only loop-back edges into logic.loop are allowed)");

  if (trigger) {
    const r = reach(trigger.id);
    const orphans = g.nodes.filter((n) => !r.has(n.id)).map((n) => n.name);
    if (orphans.length) issues.push(`nodes not reachable from the trigger: ${orphans.slice(0, 10).join(", ")}`);
  }
  for (const n of g.nodes) {
    const c = n.config ?? {};
    const need = (k: string) => { if (c[k] === undefined || c[k] === null || c[k] === "") issues.push(`node "${n.name}" (${n.type}) requires config.${k}`); };
    if (n.type === "connector.action") { need("connector"); need("action"); }
    if (n.type === "http.request") need("url");
    if (n.type === "ai.agent") { need("hireId"); need("prompt"); }
    if (n.type === "ai.division") { need("divisionId"); need("goal"); }
    if (n.type === "code.js") need("code");
    if (n.type === "logic.if" && c.condition === undefined && !(Array.isArray(c.conditions) && c.conditions.length) && c.left === undefined) {
      issues.push(`node "${n.name}" (${n.type}) requires config.condition, config.conditions[] or config.left/operator/right`);
    }
    if (n.type === "trigger.schedule" && !c.cron && !c.intervalMinutes) issues.push(`node "${n.name}" requires config.cron or config.intervalMinutes`);
  }
  return issues;
}

/** Verify ids referenced in node configs belong to the org (no cross-tenant references). */
export async function referenceIssues(tx: Tx, orgId: string, g: WorkflowGraphT): Promise<string[]> {
  const issues: string[] = [];
  const ids = (type: string, key: string) => g.nodes.filter((n) => n.type === type || type === "*")
    .map((n) => (n.config ?? {})[key]).filter((v): v is string => typeof v === "string" && v.length > 0);
  const uuidOk = (v: string) => /^[0-9a-f-]{36}$/i.test(v);
  const hireIds = ids("ai.agent", "hireId");
  const divIds = ids("ai.division", "divisionId");
  const credIds = ids("*", "credentialId");
  for (const v of [...hireIds, ...divIds, ...credIds]) if (!uuidOk(v)) issues.push(`invalid id reference: ${v.slice(0, 40)}`);
  const valid = (xs: string[]) => [...new Set(xs.filter(uuidOk))];
  if (valid(hireIds).length) {
    const rows = await tx.select({ id: hires.id, status: hires.status }).from(hires).where(and(eq(hires.orgId, orgId), inArray(hires.id, valid(hireIds))));
    const ok = new Map(rows.map((r) => [r.id, r.status]));
    for (const id of valid(hireIds)) if (!ok.has(id)) issues.push(`unknown hire ${id}`); else if (ok.get(id) === "released") issues.push(`hire ${id} has been released`);
  }
  if (valid(divIds).length) {
    const rows = await tx.select({ id: divisions.id }).from(divisions).where(and(eq(divisions.orgId, orgId), inArray(divisions.id, valid(divIds))));
    const ok = new Set(rows.map((r) => r.id));
    for (const id of valid(divIds)) if (!ok.has(id)) issues.push(`unknown division ${id}`);
  }
  if (valid(credIds).length) {
    const rows = await tx.select({ id: credentials.id, connector: credentials.connector }).from(credentials).where(and(eq(credentials.orgId, orgId), inArray(credentials.id, valid(credIds))));
    const ok = new Map(rows.map((r) => [r.id, r.connector]));
    for (const id of valid(credIds)) if (!ok.has(id)) issues.push(`unknown credential ${id}`);
    // Credentials are bound to their connector; the node's connector must be a literal (not an
    // expression) so it cannot be steered at run time.
    for (const n of g.nodes) {
      const c = n.config ?? {};
      const credId = c.credentialId;
      if (typeof credId !== "string" || !ok.has(credId)) continue;
      const nodeConnector = n.type === "http.request" ? "http" : n.type === "connector.action" ? c.connector : undefined;
      if (typeof nodeConnector !== "string" || nodeConnector.includes("{{")) {
        issues.push(`node "${n.name}" uses a credential, so its connector must be a fixed value`);
      } else if (ok.get(credId) !== nodeConnector) {
        issues.push(`node "${n.name}": credential ${credId} belongs to connector "${ok.get(credId)}", not "${nodeConnector}"`);
      }
    }
  }
  return issues;
}

export function deriveTrigger(g: WorkflowGraphT): TriggerSpec {
  const t = g.nodes.find((n) => n.type.startsWith("trigger."));
  if (!t) return { type: "manual" };
  const type = t.type.slice("trigger.".length) as TriggerSpec["type"];
  return { type, config: t.config ?? {} };
}

export function assertPublishable(g: WorkflowGraphT, refIssues: string[]) {
  const issues = [...publishIssues(g), ...refIssues];
  if (issues.length) throw new AppError(422, "workflow_invalid", "Workflow cannot be published", { issues });
}
