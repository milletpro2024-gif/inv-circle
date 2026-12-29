export type ErrorCode =
  | "unauthenticated"
  | "mfa_required"
  | "forbidden"
  | "not_found"
  | "validation_failed"
  | "conflict"
  | "rate_limited"
  | "invalid_state"
  | "internal";

const STATUS: Record<ErrorCode, number> = {
  unauthenticated: 401,
  mfa_required: 401,
  forbidden: 403,
  not_found: 404,
  validation_failed: 422,
  conflict: 409,
  rate_limited: 429,
  invalid_state: 409,
  internal: 500,
};

export class AppError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.status = STATUS[code];
  }
}

export const forbidden = (msg = "You do not have permission to perform this action.") => new AppError("forbidden", msg);
/** Not-found is also used for records outside the caller's scope, so their existence is not disclosed. */
export const notFound = (what = "Record") => new AppError("not_found", `${what} not found.`);
export const invalid = (msg: string, details?: unknown) => new AppError("validation_failed", msg, details);
export const conflict = (msg: string) => new AppError("conflict", msg);
export const invalidState = (msg: string) => new AppError("invalid_state", msg);

export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}

/** Map database errors (constraint violations) to safe messages. */
export function toAppError(e: unknown): AppError {
  if (isAppError(e)) return e;
  const err = e as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = err?.code ?? err?.cause?.code;
  const message = err?.cause?.message ?? err?.message ?? "";
  if (code === "23505") return conflict("A record with the same unique reference already exists.");
  if (code === "23514") return invalid(message.includes("unbalanced") ? "Journal entry does not balance." : "A data integrity check failed.");
  if (code === "42501") return forbidden("Posted records are immutable; use a reversal or adjustment.");
  if (code === "23503") return invalid("Referenced record does not exist.");
  // A short, non-sensitive reference (error class / database code) helps support find the cause.
  const ref = (code ?? (e as Error)?.name ?? "unknown").toString().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24);
  return new AppError("internal", `Something went wrong (ref ${ref}). The error has been logged.`);
}
