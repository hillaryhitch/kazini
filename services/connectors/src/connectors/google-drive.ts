import { randomBytes } from "node:crypto";
import { action, bearerToken, defineConnector, s } from "../framework/define.js";
import type { ActionContext } from "../framework/types.js";
import { compact, oneLine, seg } from "./lib/util.js";

const API = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FIELDS = "id,name,mimeType,size,modifiedTime,createdTime,webViewLink,parents,owners(displayName,emailAddress),trashed";
const auth = (ctx: ActionContext) => ({ authorization: `Bearer ${bearerToken(ctx)}` });

export default defineConnector({
  key: "google-drive",
  name: "Google Drive",
  category: "storage",
  icon: "googledrive",
  description: "List and inspect files and upload text documents to Google Drive.",
  auth: { type: "oauth2", fields: [{ key: "accessToken", label: "Google OAuth access token (drive scope)", secret: true }] },
  actions: {
    list_files: action<{ q?: string; pageSize?: number; pageToken?: string; orderBy?: string; includeSharedDrives?: boolean }>(
      {
        name: "List files",
        description: "List/search files with Drive query syntax (e.g. \"name contains 'budget' and trashed = false\").",
        risk: "low",
        inputSchema: s.obj({
          q: s.str("Drive search query"),
          pageSize: s.int("Page size", { minimum: 1, maximum: 1000, default: 50 }),
          pageToken: s.str("Page token"),
          orderBy: s.str("Sort, e.g. modifiedTime desc", { default: "modifiedTime desc" }),
          includeSharedDrives: s.bool("Include shared drives", { default: true }),
        }),
      },
      async (ctx, i) => {
        const shared = i.includeSharedDrives ?? true;
        const res = await ctx.http.request<{ files?: unknown[]; nextPageToken?: string }>({
          url: API,
          headers: auth(ctx),
          query: compact({
            q: i.q, pageSize: i.pageSize ?? 50, pageToken: i.pageToken, orderBy: i.orderBy ?? "modifiedTime desc",
            fields: `nextPageToken,files(${FIELDS})`,
            supportsAllDrives: shared, includeItemsFromAllDrives: shared,
          }),
          serviceName: "Google Drive API",
        });
        return { files: res.data.files ?? [], nextPageToken: res.data.nextPageToken ?? null };
      },
    ),
    get_file: action<{ fileId: string }>(
      {
        name: "Get file metadata",
        description: "Get metadata of a file or folder.",
        risk: "low",
        inputSchema: s.obj({ fileId: s.str("File id", { minLength: 1 }) }, ["fileId"]),
      },
      async (ctx, i) => {
        const res = await ctx.http.request({
          url: `${API}/${seg(i.fileId, "fileId")}`,
          headers: auth(ctx),
          query: { fields: FIELDS, supportsAllDrives: true },
          serviceName: "Google Drive API",
        });
        return res.data;
      },
    ),
    upload_text_file: action<{ name: string; content: string; mimeType?: string; folderId?: string; convertToGoogleDoc?: boolean }>(
      {
        name: "Upload text file",
        description: "Create a file from text content (optionally converted to a Google Doc).",
        risk: "high",
        inputSchema: s.obj(
          {
            name: s.str("File name", { minLength: 1, maxLength: 255 }),
            content: s.str("Text content", { maxLength: 5_000_000 }),
            mimeType: s.str("Content MIME type", { default: "text/plain" }),
            folderId: s.str("Parent folder id"),
            convertToGoogleDoc: s.bool("Convert to Google Docs format", { default: false }),
          },
          ["name", "content"],
        ),
      },
      async (ctx, i) => {
        const boundary = `kz${randomBytes(12).toString("hex")}`;
        const contentType = oneLine(i.mimeType ?? "text/plain");
        const meta = compact({
          name: i.name,
          parents: i.folderId ? [i.folderId] : undefined,
          mimeType: i.convertToGoogleDoc ? "application/vnd.google-apps.document" : contentType,
        });
        const body =
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
          `--${boundary}\r\nContent-Type: ${contentType}; charset=UTF-8\r\n\r\n${i.content}\r\n--${boundary}--`;
        const res = await ctx.http.request<Record<string, unknown>>({
          method: "POST",
          url: UPLOAD,
          headers: { ...auth(ctx), "content-type": `multipart/related; boundary=${boundary}` },
          query: { uploadType: "multipart", supportsAllDrives: true, fields: FIELDS },
          body,
          serviceName: "Google Drive API",
        });
        return res.data;
      },
    ),
  },
});
