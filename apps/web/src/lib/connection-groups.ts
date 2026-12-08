import type { Connector } from "./types";

/** Connector category -> the group people look for. Categories not listed are not offered here. */
export const CONNECTION_GROUPS: Array<{ title: string; categories: string[] }> = [
  { title: "Email", categories: ["email"] },
  { title: "Databases", categories: ["database"] },
  { title: "Files and sheets", categories: ["storage"] },
  { title: "Messaging and calendar", categories: ["communication", "productivity"] },
  { title: "Service and CRM", categories: ["crm", "project-management"] },
  { title: "Payments", categories: ["payments"] },
  /** Created by importing an agent (Hire talent, Import agent); shown to admins so they can see and remove them. */
  { title: "Imported agent sources", categories: ["agent-source"] },
];

export function groupConnectors(cs: Connector[]) {
  return CONNECTION_GROUPS.map((g) => ({ title: g.title, items: cs.filter((c) => g.categories.includes(c.category) && (c.auth.type !== "none" || (c.auth.accepts?.length ?? 0) > 0)) })).filter((g) => g.items.length);
}

