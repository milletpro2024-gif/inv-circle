/** Shared plumbing for server actions: auth, transactions, error mapping, revalidation. */
import "server-only";
import { ZodError } from "zod";
import { revalidatePath } from "next/cache";
import { getDb, type DB, type Executor } from "@/db/client";
import { isAppError, toAppError } from "./errors";
import { currentActor } from "./session";
import type { Actor, Role } from "./rbac";

export interface ActionState {
  ok?: boolean;
  message?: string;
  error?: string;
  details?: string[];
  fieldErrors?: Record<string, string>;
  data?: Record<string, unknown>;
  at?: number;
}

export function fail(e: unknown): ActionState {
  if (e instanceof ZodError) {
    const fieldErrors: Record<string, string> = {};
    for (const i of e.issues) fieldErrors[i.path.join(".") || "_"] = i.message;
    return { ok: false, error: "Please correct the highlighted fields.", fieldErrors, at: Date.now() };
  }
  const err = toAppError(e);
  if (!isAppError(e)) console.error("[action]", e);
  const details = Array.isArray(err.details) ? (err.details as string[]) : undefined;
  return { ok: false, error: err.message, details, at: Date.now() };
}

export async function act(
  fn: (ctx: { db: Executor; root: DB; actor: Actor }) => Promise<string | ActionState | void>,
  opts: { roles?: Role[]; revalidate?: string[]; transaction?: boolean } = {},
): Promise<ActionState> {
  try {
    const actor = await currentActor();
    if (!actor) return { ok: false, error: "Your session has expired. Please sign in again.", at: Date.now() };
    if (opts.roles && !opts.roles.includes(actor.role)) return { ok: false, error: "You do not have permission to perform this action.", at: Date.now() };
    const db = await getDb();
    const run = (exec: Executor) => fn({ db: exec, root: db, actor });
    const res = opts.transaction === false ? await run(db) : await db.transaction((tx) => run(tx));
    for (const p of opts.revalidate ?? []) revalidatePath(p, "layout");
    if (typeof res === "string") return { ok: true, message: res, at: Date.now() };
    return { ok: true, ...(res ?? {}), at: Date.now() };
  } catch (e) {
    return fail(e);
  }
}

export function str(fd: FormData, k: string): string {
  const v = fd.get(k);
  return typeof v === "string" ? v.trim() : "";
}
export function optStr(fd: FormData, k: string): string | null {
  const v = str(fd, k);
  return v ? v : null;
}
