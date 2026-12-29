/**
 * Route-handler wrapper for /api/v1: authentication (session cookie or
 * `Authorization: Bearer <session token>`), MFA enforcement, same-origin CSRF
 * check for cookie-authenticated writes, DB-backed rate limiting, request IDs,
 * consistent JSON errors, and no-store caching for private data.
 */
import "server-only";
import crypto from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { ZodError } from "zod";
import { getDb, type DB } from "@/db/client";
import { rateLimit, resolveSession, SESSION_COOKIE } from "./auth";
import { AppError, isAppError, toAppError } from "./errors";
import { loadActor, type Actor, type Permission, requirePermission } from "./rbac";

export interface ApiCtx {
  db: DB;
  actor: Actor;
  requestId: string;
  req: NextRequest;
}

type Handler<P> = (ctx: ApiCtx, params: P) => Promise<Response | unknown>;

function errorBody(e: AppError, requestId: string) {
  return { error: { code: e.code, message: e.message, details: e.details ?? null }, requestId };
}

export function json(data: unknown, init: ResponseInit & { requestId?: string } = {}) {
  const headers = new Headers(init.headers);
  headers.set("Cache-Control", "private, no-store");
  if (init.requestId) headers.set("X-Request-Id", init.requestId);
  return NextResponse.json({ data, requestId: init.requestId }, { ...init, headers });
}

export function api<P = Record<string, string>>(handler: Handler<P>, opts: { permission?: Permission[]; rate?: number; public?: boolean } = {}) {
  return async (req: NextRequest, ctx: { params: Promise<P> }) => {
    const requestId = req.headers.get("x-request-id") ?? crypto.randomUUID();
    try {
      const db = await getDb();
      const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || null;
      const bearer = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
      const token = bearer ?? req.cookies.get(SESSION_COOKIE)?.value;
      if (!bearer && req.method !== "GET" && req.method !== "HEAD") {
        const origin = req.headers.get("origin");
        const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
        if (!origin || new URL(origin).host !== host) throw new AppError("forbidden", "Cross-origin request blocked.");
      }
      const s = await resolveSession(db, token);
      if (!s) throw new AppError("unauthenticated", "Sign in required.");
      if (!s.mfaVerified || s.mfaEnrollRequired) throw new AppError("mfa_required", "Multi-factor verification required.");
      const actor = await loadActor(db, s.userId, { sessionId: s.sessionId, ip, userAgent: req.headers.get("user-agent"), requestId });
      if (!actor) throw new AppError("unauthenticated", "Account is not active.");
      await rateLimit(db, `api:${actor.userId}:${Math.floor(Date.now() / 60000)}`, opts.rate ?? 240, 60);
      if (opts.permission?.length) requirePermission(actor, ...opts.permission);
      const out = await handler({ db, actor, requestId, req }, await ctx.params);
      if (out instanceof Response) {
        out.headers.set("X-Request-Id", requestId);
        if (!out.headers.has("Cache-Control")) out.headers.set("Cache-Control", "private, no-store");
        return out;
      }
      return json(out, { requestId });
    } catch (e) {
      const err =
        e instanceof ZodError
          ? new AppError("validation_failed", "Request validation failed.", e.issues.map((i) => ({ path: i.path.join("."), message: i.message })))
          : toAppError(e);
      if (!isAppError(e) && !(e instanceof ZodError)) console.error(`[api ${requestId}]`, e);
      return NextResponse.json(errorBody(err, requestId), { status: err.status, headers: { "X-Request-Id": requestId, "Cache-Control": "no-store" } });
    }
  };
}

export async function body<T = Record<string, unknown>>(req: NextRequest): Promise<T> {
  const ct = req.headers.get("content-type") ?? "";
  if (!ct.includes("application/json")) throw new AppError("validation_failed", "Content-Type must be application/json.");
  const text = await req.text();
  if (text.length > 1_000_000) throw new AppError("validation_failed", "Request body too large.");
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AppError("validation_failed", "Malformed JSON.");
  }
}

export function query(req: NextRequest) {
  return Object.fromEntries(req.nextUrl.searchParams.entries());
}

/** Bearer secret check for scheduled endpoints (Vercel sends `Authorization: Bearer $CRON_SECRET`). */
export function cronAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return process.env.NODE_ENV !== "production";
  const got = req.headers.get("authorization") ?? "";
  const expected = `Bearer ${secret}`;
  return got.length === expected.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

export function fileResponse(data: Buffer | string, filename: string, type: string) {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return new Response(new Uint8Array(buf), {
    headers: {
      "Content-Type": type,
      "Content-Disposition": `attachment; filename="${filename.replace(/[^\w.\-]/g, "_")}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
