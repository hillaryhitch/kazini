import { z } from "zod";
import { and, desc, lt, or, eq, type SQL, type AnyColumn } from "drizzle-orm";
import { badRequest } from "./errors.js";

export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(200).optional(),
});

export interface Page<T> { items: T[]; nextCursor: string | null }

interface Cursor { t: string; id: string }
export function decodeCursor(cursor?: string): Cursor | null {
  if (!cursor) return null;
  try {
    const c = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Cursor;
    if (typeof c.t !== "string" || typeof c.id !== "string" || Number.isNaN(Date.parse(c.t))) throw new Error();
    if (!/^[0-9a-f-]{36}$/i.test(c.id)) throw new Error();
    return c;
  } catch {
    throw badRequest("Invalid cursor");
  }
}
export const encodeCursor = (createdAt: Date, id: string) =>
  Buffer.from(JSON.stringify({ t: createdAt.toISOString(), id })).toString("base64url");

/** Keyset condition for (created_at desc, id desc) ordering. */
export function keyset(createdAtCol: AnyColumn, idCol: AnyColumn, cursor: Cursor | null): SQL | undefined {
  if (!cursor) return undefined;
  const t = new Date(cursor.t);
  return or(lt(createdAtCol, t), and(eq(createdAtCol, t), lt(idCol, cursor.id)));
}
export const keysetOrder = (createdAtCol: AnyColumn, idCol: AnyColumn) => [desc(createdAtCol), desc(idCol)];

export function toPage<R extends { createdAt: Date; id: string }, T>(rows: R[], limit: number, map: (r: R) => T): Page<T> {
  const more = rows.length > limit;
  const slice = more ? rows.slice(0, limit) : rows;
  const last = slice[slice.length - 1];
  return { items: slice.map(map), nextCursor: more && last ? encodeCursor(last.createdAt, last.id) : null };
}
