import { ZodError, type ZodTypeAny, type z } from "zod";

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, "bad_request", message, details);
export const unauthorized = (message = "Authentication required") => new AppError(401, "unauthorized", message);
export const forbidden = (message = "You do not have permission to do that") => new AppError(403, "forbidden", message);
export const notFound = (what = "Resource") => new AppError(404, "not_found", `${what} not found`);
export const conflict = (message: string, code = "conflict") => new AppError(409, code, message);
export const unavailable = (message: string, code = "service_unavailable") => new AppError(503, code, message);

/** Parse untrusted input with zod; throws a 400 with flattened issues. */
export function parse<S extends ZodTypeAny>(schema: S, data: unknown, where = "body"): z.infer<S> {
  const r = schema.safeParse(data ?? (where === "body" ? {} : undefined));
  if (!r.success) throw validationError(r.error, where);
  return r.data;
}

export function validationError(err: ZodError, where = "body"): AppError {
  return new AppError(400, "validation_error", `Invalid ${where}`, {
    issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  });
}
