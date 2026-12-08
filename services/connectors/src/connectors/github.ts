import { action, bearerToken, defineConnector, s } from "../framework/define.js";
import { ConnectorError } from "../framework/errors.js";
import type { ActionContext } from "../framework/types.js";
import { compact, seg } from "./lib/util.js";

const API = "https://api.github.com";
const headers = (ctx: ActionContext) => ({
  authorization: `Bearer ${bearerToken(ctx)}`,
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
});
const repoProps = { owner: s.str("Repository owner", { minLength: 1 }), repo: s.str("Repository name", { minLength: 1 }) };
const repoPath = (i: { owner: string; repo: string }) => `${API}/repos/${seg(i.owner, "owner")}/${seg(i.repo, "repo")}`;

function shapeIssue(x: Record<string, unknown>) {
  return {
    number: x.number, title: x.title, state: x.state, url: x.html_url,
    user: (x.user as { login?: string } | undefined)?.login ?? null,
    labels: ((x.labels as Array<{ name?: string } | string>) ?? []).map((l) => (typeof l === "string" ? l : l.name)),
    assignees: ((x.assignees as Array<{ login?: string }>) ?? []).map((a) => a.login),
    comments: x.comments, createdAt: x.created_at, updatedAt: x.updated_at,
    isPullRequest: Boolean(x.pull_request), body: x.body ?? null,
  };
}

export default defineConnector({
  key: "github",
  name: "GitHub",
  category: "developer",
  icon: "github",
  description: "Issues, comments and file contents on GitHub (fine-grained PAT or GitHub App token).",
  auth: { type: "bearer", fields: [{ key: "token", label: "Personal access token / installation token", secret: true }] },
  actions: {
    create_issue: action<{ owner: string; repo: string; title: string; body?: string; labels?: string[]; assignees?: string[] }>(
      {
        name: "Create issue",
        description: "Open a new issue.",
        risk: "high",
        inputSchema: s.obj(
          { ...repoProps, title: s.str("Title", { minLength: 1, maxLength: 256 }), body: s.str("Markdown body"), labels: s.arr(s.str(), "Labels"), assignees: s.arr(s.str(), "Assignee logins") },
          ["owner", "repo", "title"],
        ),
      },
      async (ctx, i) => {
        const r = await ctx.http.request<Record<string, unknown>>({
          method: "POST", url: `${repoPath(i)}/issues`, headers: headers(ctx),
          json: compact({ title: i.title, body: i.body, labels: i.labels, assignees: i.assignees }), serviceName: "GitHub API",
        });
        return shapeIssue(r.data);
      },
    ),
    list_issues: action<{ owner: string; repo: string; state?: string; labels?: string; perPage?: number; page?: number; includePullRequests?: boolean }>(
      {
        name: "List issues",
        description: "List repository issues (pull requests excluded by default).",
        risk: "low",
        inputSchema: s.obj(
          {
            ...repoProps,
            state: s.str("State", { enum: ["open", "closed", "all"], default: "open" }),
            labels: s.str("Comma-separated labels"),
            perPage: s.int("Page size", { minimum: 1, maximum: 100, default: 30 }),
            page: s.int("Page number", { minimum: 1, default: 1 }),
            includePullRequests: s.bool("Include pull requests", { default: false }),
          },
          ["owner", "repo"],
        ),
      },
      async (ctx, i) => {
        const r = await ctx.http.request<Array<Record<string, unknown>>>({
          url: `${repoPath(i)}/issues`, headers: headers(ctx),
          query: compact({ state: i.state ?? "open", labels: i.labels, per_page: i.perPage ?? 30, page: i.page ?? 1 }), serviceName: "GitHub API",
        });
        const items = (r.data ?? []).map(shapeIssue).filter((x) => i.includePullRequests || !x.isPullRequest);
        return { issues: items.map(({ body, ...rest }) => ({ ...rest, body: typeof body === "string" ? body.slice(0, 2000) : null })) };
      },
    ),
    create_comment: action<{ owner: string; repo: string; issueNumber: number; body: string }>(
      {
        name: "Comment on issue/PR",
        description: "Add a comment to an issue or pull request.",
        risk: "high",
        inputSchema: s.obj({ ...repoProps, issueNumber: s.int("Issue or PR number", { minimum: 1 }), body: s.str("Markdown comment", { minLength: 1, maxLength: 65536 }) }, ["owner", "repo", "issueNumber", "body"]),
      },
      async (ctx, i) => {
        const r = await ctx.http.request<Record<string, unknown>>({
          method: "POST", url: `${repoPath(i)}/issues/${i.issueNumber}/comments`, headers: headers(ctx), json: { body: i.body }, serviceName: "GitHub API",
        });
        return { id: r.data.id, url: r.data.html_url, createdAt: r.data.created_at };
      },
    ),
    get_file: action<{ owner: string; repo: string; path: string; ref?: string; maxChars?: number }>(
      {
        name: "Get file",
        description: "Read a file's contents (decoded as UTF-8 text).",
        risk: "low",
        inputSchema: s.obj(
          { ...repoProps, path: s.str("File path in the repo", { minLength: 1 }), ref: s.str("Branch, tag or commit"), maxChars: s.int("Truncate content", { minimum: 100, maximum: 1000000, default: 200000 }) },
          ["owner", "repo", "path"],
        ),
      },
      async (ctx, i) => {
        const parts = i.path.replace(/^\/+/, "").split("/").map((p) => seg(p, "path"));
        const r = await ctx.http.request<Record<string, unknown> | unknown[]>({
          url: `${repoPath(i)}/contents/${parts.join("/")}`, headers: headers(ctx), query: compact({ ref: i.ref }), serviceName: "GitHub API",
        });
        if (Array.isArray(r.data)) throw new ConnectorError("invalid_input", "Path is a directory, not a file");
        const d = r.data;
        if (d.type !== "file") throw new ConnectorError("invalid_input", `Path is a ${String(d.type)}, not a file`);
        const content = d.encoding === "base64" && typeof d.content === "string" ? Buffer.from(d.content, "base64").toString("utf8") : "";
        const max = i.maxChars ?? 200000;
        return { path: d.path, sha: d.sha, size: d.size, url: d.html_url, content: content.slice(0, max), truncated: content.length > max || (d.encoding !== "base64" && Number(d.size) > 0) };
      },
    ),
  },
});
