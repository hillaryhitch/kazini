import type { ToolGrant } from "@kazini/shared";
import type { CatalogAction, Connectors } from "../clients/connectors.js";
import { HIGH_RISK_MARKER } from "../llm/fake.js";
import type { ToolDef } from "../llm/types.js";
import { isPlainObject } from "../util.js";

export interface GrantedTool {
  name: string;
  grant: ToolGrant;
  action: CatalogAction;
  def: ToolDef;
}

/** OpenAI-style function names: ^[a-zA-Z0-9_-]{1,64}$ */
export function toolName(connector: string, action: string): string {
  const raw = `${connector}__${action}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  return raw.length <= 64 ? raw : raw.slice(0, 55) + "_" + hash(raw).slice(0, 8);
}

function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** Normalise a connector JSON schema into something every provider accepts as function parameters. */
export function normaliseSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const s = isPlainObject(schema) ? { ...schema } : {};
  if (s.type !== "object") return { type: "object", properties: {}, additionalProperties: true };
  if (!isPlainObject(s.properties)) s.properties = {};
  delete s.$schema;
  return s;
}

export const RESERVED_TOOL_NAMES = new Set(["finish", "ask_human", "delegate", "review"]);

/** Resolve the hire's grants against the connector catalog. Grants without a catalog entry are skipped. */
export async function resolveGrantedTools(
  grants: ToolGrant[],
  connectors: Connectors,
): Promise<{ tools: GrantedTool[]; missing: ToolGrant[] }> {
  const tools: GrantedTool[] = [];
  const missing: ToolGrant[] = [];
  const seen = new Set<string>();
  for (const grant of grants) {
    const action = await connectors.findAction(grant.connector, grant.action);
    if (!action) {
      missing.push(grant);
      continue;
    }
    const name = toolName(grant.connector, grant.action);
    if (seen.has(name) || RESERVED_TOOL_NAMES.has(name)) continue;
    seen.add(name);
    const riskNote = action.risk === "high" ? ` ${HIGH_RISK_MARKER} — may require human approval]` : " [risk: low]";
    tools.push({
      name,
      grant,
      action,
      def: {
        type: "function",
        function: {
          name,
          description: `${action.name || action.key}: ${action.description || "Connector action"} (connector: ${grant.connector})${riskNote}`.slice(0, 1024),
          parameters: normaliseSchema(action.inputSchema),
        },
      },
    });
  }
  return { tools, missing };
}

export const FINISH_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "finish",
    description: "Finish the task. Provide the complete final result (markdown allowed) and a one-line summary.",
    parameters: {
      type: "object",
      properties: {
        result: { type: "string", description: "The complete final deliverable." },
        summary: { type: "string", description: "One-line summary of what was achieved." },
      },
      required: ["result"],
    },
  },
};

export const ASK_HUMAN_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "ask_human",
    description: "Ask a human supervisor a question when you need a decision or missing information. Execution pauses until they answer.",
    parameters: {
      type: "object",
      properties: { question: { type: "string", description: "A clear, specific question." } },
      required: ["question"],
    },
  },
};
