/**
 * Next.js request integration: resolves the signed-in actor from the session
 * cookie on every request (scope re-read from the DB, so revocation is immediate).
 */
import "server-only";
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import crypto from "node:crypto";
import { getDb } from "@/db/client";
import { resolveSession, SESSION_COOKIE, type SessionInfo } from "./auth";
import { loadActor, type Actor, type Role } from "./rbac";

export async function clientInfo() {
  const h = await headers();
  const ip = (h.get("x-forwarded-for") ?? "").split(",")[0].trim() || h.get("x-real-ip") || null;
  return { ip, userAgent: h.get("user-agent"), requestId: h.get("x-request-id") ?? crypto.randomUUID() };
}

export const currentSession = cache(async (): Promise<SessionInfo | null> => {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return resolveSession(await getDb(), token);
});

export const currentActor = cache(async (): Promise<Actor | null> => {
  const s = await currentSession();
  if (!s || !s.mfaVerified || s.mfaEnrollRequired) return null;
  const info = await clientInfo();
  return loadActor(await getDb(), s.userId, { sessionId: s.sessionId, ...info });
});

export function homeFor(role: Role) {
  return role === "admin" ? "/admin/overview" : role === "coordinator" ? "/coordinator/overview" : "/portal/overview";
}

/** Page guard: redirects to sign-in / MFA, or to the user's own workspace for the wrong role. */
export async function requireActor(...roles: Role[]): Promise<Actor> {
  const s = await currentSession();
  if (!s) redirect("/login");
  if (s.mfaEnrollRequired) redirect("/mfa/setup");
  if (!s.mfaVerified) redirect("/mfa");
  const a = await currentActor();
  if (!a) redirect("/login");
  if (roles.length && !roles.includes(a.role)) redirect(homeFor(a.role));
  return a;
}

export async function setSessionCookie(token: string, maxAgeSeconds: number) {
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: maxAgeSeconds,
  });
}

export async function clearSessionCookie() {
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
}
