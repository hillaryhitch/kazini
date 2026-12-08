import type { NodeType } from "@kazini/shared";
import {
  Play, Clock, Webhook, Mail, Plug, Globe, GitBranch, Split, Repeat, Merge, Timer, PenLine, Code2, Bot, Network, UserCheck, Flag,
  type LucideIcon,
} from "lucide-react";

export type NodeGroup = "Triggers" | "Connectors" | "AI" | "Logic" | "Data & Code" | "Human";
export interface NodeMeta { type: NodeType; label: string; group: NodeGroup; icon: LucideIcon; description: string; defaults: Record<string, unknown>; tone: "accent" | "info" | "success" | "warning" | "neutral" }

export const NODE_META: Record<NodeType, NodeMeta> = {
  "trigger.manual": { type: "trigger.manual", label: "Manual trigger", group: "Triggers", icon: Play, description: "Start the workflow by hand or from the API.", defaults: {}, tone: "success" },
  "trigger.schedule": { type: "trigger.schedule", label: "Schedule", group: "Triggers", icon: Clock, description: "Run on a cron schedule.", defaults: { cron: "0 7 * * 1-5", timezone: "Africa/Nairobi" }, tone: "success" },
  "trigger.email": { type: "trigger.email", label: "Email arrives", group: "Triggers", icon: Mail, description: "Start when a message reaches your inbound address.", defaults: { fromContains: "", subjectContains: "" }, tone: "success" },
  "trigger.webhook": { type: "trigger.webhook", label: "Webhook", group: "Triggers", icon: Webhook, description: "Start when an HTTP request arrives.", defaults: { method: "POST", auth: "hmac" }, tone: "success" },
  "connector.action": { type: "connector.action", label: "Connector action", group: "Connectors", icon: Plug, description: "Call an action on a connected app.", defaults: { input: {} }, tone: "info" },
  "http.request": { type: "http.request", label: "HTTP request", group: "Connectors", icon: Globe, description: "Call any HTTPS endpoint.", defaults: { method: "GET", url: "" }, tone: "info" },
  "logic.if": { type: "logic.if", label: "If", group: "Logic", icon: GitBranch, description: "Branch on a condition.", defaults: { condition: { left: "", operator: "eq", right: "" } }, tone: "warning" },
  "logic.switch": { type: "logic.switch", label: "Switch", group: "Logic", icon: Split, description: "Route to one of several branches.", defaults: { value: "", cases: [{ key: "a", label: "Case A" }] }, tone: "warning" },
  "logic.loop": { type: "logic.loop", label: "Loop", group: "Logic", icon: Repeat, description: "Run steps for each item in a list.", defaults: { items: "{{ $json.items }}" }, tone: "warning" },
  "logic.merge": { type: "logic.merge", label: "Merge", group: "Logic", icon: Merge, description: "Wait for branches and combine them.", defaults: { mode: "wait_all" }, tone: "warning" },
  "logic.wait": { type: "logic.wait", label: "Wait", group: "Logic", icon: Timer, description: "Pause for a period of time.", defaults: { amount: 5, unit: "minutes" }, tone: "warning" },
  "data.set": { type: "data.set", label: "Set fields", group: "Data & Code", icon: PenLine, description: "Add or rename fields.", defaults: { fields: [{ key: "", value: "" }] }, tone: "neutral" },
  "code.js": { type: "code.js", label: "Code", group: "Data & Code", icon: Code2, description: "Run sandboxed JavaScript (no network).", defaults: { code: "return { ...$json };", timeoutMs: 2000 }, tone: "neutral" },
  "ai.agent": { type: "ai.agent", label: "Hired agent", group: "AI", icon: Bot, description: "Give a step to one of your hires.", defaults: { prompt: "" }, tone: "accent" },
  "ai.division": { type: "ai.division", label: "Division", group: "AI", icon: Network, description: "Give a goal to a whole division.", defaults: { goal: "" }, tone: "accent" },
  "human.approval": { type: "human.approval", label: "Human approval", group: "Human", icon: UserCheck, description: "Pause until a person approves.", defaults: { approvers: "manager", message: "", timeoutHours: 24 }, tone: "accent" },
  output: { type: "output", label: "Output", group: "Data & Code", icon: Flag, description: "Final result of the workflow.", defaults: {}, tone: "neutral" },
};
export const NODE_GROUP_ORDER: NodeGroup[] = ["Triggers", "Connectors", "AI", "Logic", "Data & Code", "Human"];

export interface HandleSpec { id: string | undefined; label?: string }
export function outputHandles(type: NodeType, config: Record<string, unknown>): HandleSpec[] {
  if (type === "output") return [];
  if (type === "logic.if") return [{ id: "true", label: "true" }, { id: "false", label: "false" }];
  if (type === "logic.loop") return [{ id: "loop", label: "each" }, { id: "done", label: "done" }];
  if (type === "logic.switch") {
    const cases = Array.isArray(config.cases) ? (config.cases as Array<{ key: string; label?: string }>) : [];
    return [...cases.map((c) => ({ id: c.key, label: c.label || c.key })), { id: "default", label: "default" }];
  }
  return [{ id: undefined }];
}
export function hasInput(type: NodeType) { return !type.startsWith("trigger."); }
