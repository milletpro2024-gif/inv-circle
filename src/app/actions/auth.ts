"use server";

import { redirect } from "next/navigation";
import QRCode from "qrcode";
import { getDb } from "@/db/client";
import {
  acceptInvite,
  beginMfaEnrollment,
  confirmMfaEnrollment,
  login,
  logout,
  requestPasswordReset,
  resetPassword,
  SESSION_TTL_HOURS,
  verifyMfaForSession,
} from "@/server/auth";
import { fail, str, type ActionState } from "@/server/action";
import { clearSessionCookie, clientInfo, currentSession, homeFor, setSessionCookie } from "@/server/session";
import { totpUri } from "@/server/crypto";
import { users } from "@/db/schema";
import { eq } from "drizzle-orm";

export async function loginAction(_: ActionState, fd: FormData): Promise<ActionState> {
  let dest = "/";
  try {
    const db = await getDb();
    const { ip, userAgent } = await clientInfo();
    // Not in a transaction: failed attempts, rate-limit counters and lockouts must persist when login throws.
    const r = await login(db, str(fd, "email"), str(fd, "password"), ip, userAgent);
    await setSessionCookie(r.token, SESSION_TTL_HOURS * 3600);
    dest = r.mfaEnrollRequired ? "/mfa/setup" : r.mfaPending ? "/mfa" : homeFor(r.role);
  } catch (e) {
    return fail(e);
  }
  redirect(dest);
}

export async function verifyMfaAction(_: ActionState, fd: FormData): Promise<ActionState> {
  let dest = "/";
  try {
    const s = await currentSession();
    if (!s) return { ok: false, error: "Your sign-in expired. Please sign in again.", at: Date.now() };
    const db = await getDb();
    await verifyMfaForSession(db, s.sessionId, str(fd, "code"));
    dest = homeFor(s.role);
  } catch (e) {
    return fail(e);
  }
  redirect(dest);
}

export async function mfaSetupData(): Promise<{ secret: string; uri: string; qr: string } | null> {
  const s = await currentSession();
  if (!s) return null;
  const db = await getDb();
  const secret = await beginMfaEnrollment(db, s.userId);
  const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, s.userId));
  const uri = totpUri(secret, u.email);
  const qr = await QRCode.toDataURL(uri, { margin: 1, width: 220, color: { dark: "#14152F", light: "#FFFFFF" } });
  return { secret, uri, qr };
}

export async function confirmMfaAction(_: ActionState, fd: FormData): Promise<ActionState> {
  let dest = "/";
  try {
    const s = await currentSession();
    if (!s) return { ok: false, error: "Your sign-in expired. Please sign in again.", at: Date.now() };
    const db = await getDb();
    await confirmMfaEnrollment(db, s.userId, s.sessionId, str(fd, "code"));
    dest = homeFor(s.role);
  } catch (e) {
    return fail(e);
  }
  redirect(dest);
}

export async function logoutAction(): Promise<void> {
  const s = await currentSession();
  if (s) await logout(await getDb(), s.sessionId);
  await clearSessionCookie();
  redirect("/login");
}

export async function acceptInviteAction(_: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const pw = str(fd, "password");
    if (pw !== str(fd, "confirm")) return { ok: false, error: "Passwords do not match.", fieldErrors: { confirm: "Passwords do not match." }, at: Date.now() };
    const db = await getDb();
    await db.transaction((tx) => acceptInvite(tx, str(fd, "token"), pw));
  } catch (e) {
    return fail(e);
  }
  redirect("/login?ok=Your+account+is+ready.+Sign+in+to+continue.");
}

export async function forgotAction(_: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const db = await getDb();
    const { ip } = await clientInfo();
    await requestPasswordReset(db, str(fd, "email"), ip);
    return { ok: true, message: "If an active account exists for that email, a reset link has been sent. It expires in 30 minutes.", at: Date.now() };
  } catch (e) {
    return fail(e);
  }
}

export async function resetAction(_: ActionState, fd: FormData): Promise<ActionState> {
  try {
    if (str(fd, "password") !== str(fd, "confirm")) return { ok: false, error: "Passwords do not match.", at: Date.now() };
    const db = await getDb();
    await db.transaction((tx) => resetPassword(tx, str(fd, "token"), str(fd, "password")));
  } catch (e) {
    return fail(e);
  }
  redirect("/login?ok=Password+updated.+All+sessions+were+signed+out.");
}
