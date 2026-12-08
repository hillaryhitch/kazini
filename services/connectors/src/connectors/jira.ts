import { action, credField, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { compact, httpsBase, seg } from "./lib/util.js";

function api(ctx: ActionContext) {
  const base = httpsBase(credField(ctx, "baseUrl", "siteUrl"), "baseUrl");
  const user = credField(ctx, "username", "email");
  const token = credField(ctx, "password", "apiToken");
  const headers = { authorization: `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}` };
  return {
    base,
    async request(c: ActionContext, method: "GET" | "POST" | "PUT", path: string, json?: unknown, idempotent?: boolean): Promise<unknown> {
      const res = await c.http.request({ method, url: `${base}/rest/api/3${path}`, headers, json, idempotent, serviceName: "Jira API" });
      return res.data;
    },
  };
}

/** Plain text -> Atlassian Document Format. */
export function toAdf(text: string) {
  const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  return {
    type: "doc",
    version: 1,
    content: (paras.length ? paras : [" "]).map((p) => ({
      type: "paragraph",
      content: p.split("\n").flatMap((line, idx, arr) => [
        { type: "text", text: line || " " },
        ...(idx < arr.length - 1 ? [{ type: "hardBreak" }] : []),
      ]),
    })),
  };
}

function adfText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const n = node as { type?: string; text?: string; content?: unknown[] };
  if (n.type === "text") return n.text ?? "";
  if (n.type === "hardBreak") return "\n";
  const inner = (n.content ?? []).map(adfText).join("");
  return n.type === "paragraph" || n.type === "heading" ? `${inner}\n` : inner;
}

function shapeIssue(i: Record<string, unknown>, base: string) {
  const f = (i.fields ?? {}) as Record<string, unknown>;
  const name = (x: unknown) => (x as { name?: string; displayName?: string } | null)?.name ?? (x as { displayName?: string } | null)?.displayName ?? null;
  return {
    id: i.id, key: i.key, url: `${base}/browse/${String(i.key)}`,
    summary: f.summary ?? null, status: name(f.status), issueType: name(f.issuetype), priority: name(f.priority),
    assignee: name(f.assignee), reporter: name(f.reporter), labels: f.labels ?? [],
    created: f.created ?? null, updated: f.updated ?? null,
    description: f.description ? adfText(f.description).trim() : null,
  };
}

const keyProp = s.str("Issue key or id, e.g. OPS-123", { minLength: 1 });

export default defineConnector({
  key: "jira",
  name: "Jira Cloud",
  category: "project-management",
  icon: "jira",
  description: "Create, search, comment on and transition Jira issues (Jira Cloud REST v3).",
  auth: {
    type: "basic",
    fields: [
      { key: "baseUrl", label: "Site URL, e.g. https://acme.atlassian.net", secret: false },
      { key: "username", label: "Account email", secret: false },
      { key: "password", label: "API token", secret: true },
    ],
  },
  actions: {
    create_issue: action<{ projectKey: string; summary: string; issueType?: string; description?: string; labels?: string[]; priority?: string; assigneeAccountId?: string; fields?: Record<string, unknown> }>(
      {
        name: "Create issue",
        description: "Create an issue in a project.",
        risk: "high",
        inputSchema: s.obj(
          {
            projectKey: s.str("Project key", { minLength: 1 }),
            summary: s.str("Summary", { minLength: 1, maxLength: 255 }),
            issueType: s.str("Issue type name", { default: "Task" }),
            description: s.str("Plain-text description"),
            labels: s.arr(s.str(), "Labels"),
            priority: s.str("Priority name"),
            assigneeAccountId: s.str("Assignee account id"),
            fields: s.map("Additional raw fields (custom fields)"),
          },
          ["projectKey", "summary"],
        ),
      },
      async (ctx, i) => {
        const a = api(ctx);
        const fields = compact({
          ...(i.fields ?? {}),
          project: { key: i.projectKey },
          summary: i.summary,
          issuetype: { name: i.issueType ?? "Task" },
          description: i.description ? toAdf(i.description) : undefined,
          labels: i.labels,
          priority: i.priority ? { name: i.priority } : undefined,
          assignee: i.assigneeAccountId ? { accountId: i.assigneeAccountId } : undefined,
        });
        const res = await a.request(ctx, "POST", "/issue", { fields });
        const d = res as { id: string; key: string };
        return { id: d.id, key: d.key, url: `${a.base}/browse/${d.key}` };
      },
    ),
    search_issues: action<{ jql: string; maxResults?: number; fields?: string[]; nextPageToken?: string }>(
      {
        name: "Search issues (JQL)",
        description: "Search issues with JQL (uses the /search/jql endpoint).",
        risk: "low",
        inputSchema: s.obj(
          {
            jql: s.str("JQL, e.g. project = OPS AND status != Done ORDER BY created DESC", { minLength: 1 }),
            maxResults: s.int("Max results", { minimum: 1, maximum: 100, default: 25 }),
            fields: s.arr(s.str(), "Fields to return", { default: ["summary", "status", "issuetype", "priority", "assignee", "reporter", "labels", "created", "updated"] }),
            nextPageToken: s.str("Page token"),
          },
          ["jql"],
        ),
      },
      async (ctx, i) => {
        const a = api(ctx);
        const d = (await a.request(ctx, "POST", "/search/jql", compact({ jql: i.jql, maxResults: i.maxResults ?? 25, fields: i.fields, nextPageToken: i.nextPageToken }), true)) as {
          issues?: Array<Record<string, unknown>>;
          nextPageToken?: string;
          isLast?: boolean;
        };
        const base = a.base;
        return { issues: (d.issues ?? []).map((x) => shapeIssue(x, base)), nextPageToken: d.nextPageToken ?? null, isLast: d.isLast ?? true };
      },
    ),
    get_issue: action<{ issueKey: string }>(
      { name: "Get issue", description: "Get an issue with its description.", risk: "low", inputSchema: s.obj({ issueKey: keyProp }, ["issueKey"]) },
      async (ctx, i) => {
        const a = api(ctx);
        const d = (await a.request(ctx, "GET", `/issue/${seg(i.issueKey, "issueKey")}`)) as Record<string, unknown>;
        return shapeIssue(d, a.base);
      },
    ),
    add_comment: action<{ issueKey: string; body: string }>(
      {
        name: "Add comment",
        description: "Add a comment to an issue.",
        risk: "high",
        inputSchema: s.obj({ issueKey: keyProp, body: s.str("Comment text", { minLength: 1, maxLength: 32000 }) }, ["issueKey", "body"]),
      },
      async (ctx, i) => {
        const a = api(ctx);
        const d = (await a.request(ctx, "POST", `/issue/${seg(i.issueKey, "issueKey")}/comment`, { body: toAdf(i.body) })) as Record<string, unknown>;
        return { id: d.id, created: d.created };
      },
    ),
    transition_issue: action<{ issueKey: string; transition: string; comment?: string }>(
      {
        name: "Transition issue",
        description: "Move an issue to another status by transition name (e.g. 'Done') or id.",
        risk: "high",
        inputSchema: s.obj(
          { issueKey: keyProp, transition: s.str("Transition name or id", { minLength: 1 }), comment: s.str("Optional comment") },
          ["issueKey", "transition"],
        ),
      },
      async (ctx, i) => {
        const a = api(ctx);
        const path = `/issue/${seg(i.issueKey, "issueKey")}/transitions`;
        const list = (await a.request(ctx, "GET", path)) as { transitions?: Array<{ id: string; name: string; to?: { name?: string } }> };
        const wanted = i.transition.toLowerCase();
        const t = (list.transitions ?? []).find((x) => x.id === i.transition || x.name.toLowerCase() === wanted || x.to?.name?.toLowerCase() === wanted);
        if (!t) {
          const names = (list.transitions ?? []).map((x) => x.name).join(", ");
          throw new ConnectorError("invalid_input", `Transition "${i.transition}" is not available for ${i.issueKey}. Available: ${names || "none"}`);
        }
        await a.request(ctx, "POST", path, compact({
          transition: { id: t.id },
          update: i.comment ? { comment: [{ add: { body: toAdf(i.comment) } }] } : undefined,
        }));
        return { transitioned: true, transitionId: t.id, transitionName: t.name, toStatus: t.to?.name ?? null };
      },
    ),
  },
});

