/**
 * Identity: invite-only onboarding, email verification via invite token,
 * scrypt passwords, TOTP MFA (mandatory for admins), lockout, DB-backed rate
 * limits, session revocation and login history. Framework-independent.
 */
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import type { Executor } from "@/db/client";
import { investorMemberships, investors, invites, loginHistory, passwordResets, sessions, settings, users } from "@/db/schema";
import {
  decryptField,
  encryptField,
  generateTotpSecret,
  hashPassword,
  passwordPolicyErrors,
  randomToken,
  sha256,
  verifyPassword,
  verifyTotp,
} from "./crypto";
import { AppError, forbidden, invalid, notFound } from "./errors";
import { audit } from "./audit";
import { type Actor, type Role, requirePermission } from "./rbac";
import { rows } from "./ids";

export const SESSION_COOKIE = "ic_session";
export const SESSION_TTL_HOURS = Number(process.env.SESSION_TTL_HOURS || 12);
export const SESSION_IDLE_MINUTES = Number(process.env.SESSION_IDLE_MINUTES || 60);
const LOCKOUT_THRESHOLD = 5;
const LOCKOUT_MINUTES = 15;
const INVITE_TTL_HOURS = 72;
const RESET_TTL_MINUTES = 30;

/**
 * Owner switch: settings key "mfa.suspended" = true turns two-factor sign-in off for everyone
 * (enrolled secrets are kept, so switching it back on restores codes as before). Cached briefly.
 */
let mfaCache: { at: number; v: boolean } | null = null;
export function resetMfaCache() {
  mfaCache = null;
}
export async function mfaSuspended(db: Executor): Promise<boolean> {
  if (mfaCache && Date.now() - mfaCache.at < 30_000) return mfaCache.v;
  const [row] = await db.select().from(settings).where(eq(settings.key, "mfa.suspended"));
  const v = row?.value === true;
  mfaCache = { at: Date.now(), v };
  return v;
}

export function appUrl(): string {
  return (process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
}

/** Fixed-window rate limit stored in Postgres (works across serverless instances). */
export async function rateLimit(db: Executor, key: string, limit: number, windowSeconds: number): Promise<void> {
  const r = rows<{ count: number }>(
    await db.execute(sql`
      insert into rate_limits (key, window_start, count) values (${key}, now(), 1)
      on conflict (key) do update set
        count = case when rate_limits.window_start < now() - make_interval(secs => ${windowSeconds}) then 1 else rate_limits.count + 1 end,
        window_start = case when rate_limits.window_start < now() - make_interval(secs => ${windowSeconds}) then now() else rate_limits.window_start end
      returning count`),
  );
  if ((r[0]?.count ?? 0) > limit) throw new AppError("rate_limited", "Too many attempts. Please wait and try again.");
}

export interface InviteInput {
  email: string;
  name: string;
  role: Role;
  phone?: string | null;
  title?: string | null;
  investorId?: string | null;
  membershipRole?: "owner" | "signatory" | "viewer";
  allEntities?: boolean;
}

export async function inviteUser(db: Executor, actor: Actor, input: InviteInput): Promise<{ userId: string; inviteUrl: string }> {
  requirePermission(actor, "users.manage");
  const email = input.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw invalid("Enter a valid email address.");
  const [existing] = await db.select().from(users).where(sql`lower(${users.email}) = ${email}`);
  let userId: string;
  if (existing) {
    if (existing.status !== "invited") throw invalid("A user with this email already exists.");
    userId = existing.id;
  } else {
    const [u] = await db
      .insert(users)
      .values({
        email,
        name: input.name.trim(),
        role: input.role,
        phone: input.phone ?? null,
        title: input.title ?? null,
        status: "invited",
        mfaRequired: input.role === "admin",
        allEntities: input.role === "admin" ? (input.allEntities ?? true) : false,
      })
      .returning();
    userId = u.id;
  }
  if (input.role === "user") {
    if (!input.investorId) throw invalid("Investor users must be linked to an investor account.");
    const [inv] = await db.select().from(investors).where(eq(investors.id, input.investorId));
    if (!inv) throw notFound("Investor");
    await db
      .insert(investorMemberships)
      .values({ userId, investorId: input.investorId, membershipRole: input.membershipRole ?? "owner" })
      .onConflictDoNothing();
  }
  const token = randomToken();
  await db.update(invites).set({ revokedAt: new Date() }).where(and(eq(invites.userId, userId), isNull(invites.acceptedAt)));
  await db.insert(invites).values({
    tokenHash: sha256(token),
    email,
    userId,
    invitedBy: actor.userId,
    expiresAt: new Date(Date.now() + INVITE_TTL_HOURS * 3600_000),
  });
  await audit(db, actor, { action: "user.invited", targetType: "user", targetId: userId, investorId: input.investorId, changes: { after: { email, role: input.role } } });
  const inviteUrl = `${appUrl()}/invite/${token}`;
  return { userId, inviteUrl };
}

export async function inspectInvite(db: Executor, token: string) {
  const [inv] = await db
    .select({ id: invites.id, email: invites.email, userId: invites.userId, name: users.name, role: users.role })
    .from(invites)
    .innerJoin(users, eq(users.id, invites.userId))
    .where(and(eq(invites.tokenHash, sha256(token)), isNull(invites.acceptedAt), isNull(invites.revokedAt), gt(invites.expiresAt, new Date())));
  return inv ?? null;
}

export async function acceptInvite(db: Executor, token: string, password: string): Promise<{ userId: string; role: Role }> {
  const inv = await inspectInvite(db, token);
  if (!inv) throw invalid("This invitation link is invalid or has expired. Ask your administrator for a new one.");
  const errs = passwordPolicyErrors(password);
  if (errs.length) throw invalid(`Password must contain ${errs.join(", ")}.`);
  await db.update(invites).set({ acceptedAt: new Date() }).where(eq(invites.id, inv.id));
  await db
    .update(users)
    .set({ passwordHash: await hashPassword(password), status: "active", emailVerifiedAt: new Date(), updatedAt: new Date() })
    .where(eq(users.id, inv.userId));
  await audit(db, null, { action: "user.invite_accepted", targetType: "user", targetId: inv.userId });
  return { userId: inv.userId, role: inv.role as Role };
}

export interface LoginResult {
  token: string;
  sessionId: string;
  userId: string;
  role: Role;
  mfaPending: boolean;
  mfaEnrollRequired: boolean;
}

export async function login(db: Executor, email: string, password: string, ip: string | null, userAgent: string | null): Promise<LoginResult> {
  const e = email.trim().toLowerCase();
  await rateLimit(db, `login:ip:${ip ?? "unknown"}`, 30, 900);
  await rateLimit(db, `login:email:${e}`, 10, 900);
  const [u] = await db.select().from(users).where(sql`lower(${users.email}) = ${e}`);
  const fail = async (reason: string, userId?: string) => {
    await db.insert(loginHistory).values({ userId: userId ?? null, email: e, success: false, reason, ip, userAgent });
    throw invalid("Email or password is incorrect, or the account is not active.");
  };
  if (!u) {
    await verifyPassword(password, null);
    return fail("unknown_user");
  }
  if (u.lockedUntil && u.lockedUntil > new Date()) {
    await db.insert(loginHistory).values({ userId: u.id, email: e, success: false, reason: "locked", ip, userAgent });
    throw new AppError("rate_limited", "Account temporarily locked after repeated failed attempts. Try again later or reset your password.");
  }
  const ok = await verifyPassword(password, u.passwordHash);
  if (!ok) {
    const failed = u.failedLogins + 1;
    await db
      .update(users)
      .set({ failedLogins: failed, lockedUntil: failed >= LOCKOUT_THRESHOLD ? new Date(Date.now() + LOCKOUT_MINUTES * 60_000) : null })
      .where(eq(users.id, u.id));
    return fail("bad_password", u.id);
  }
  if (u.status !== "active") return fail(`status_${u.status}`, u.id);
  await db.update(users).set({ failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() }).where(eq(users.id, u.id));
  const token = randomToken();
  const suspended = await mfaSuspended(db);
  const needsMfa = u.mfaEnabled && !suspended;
  const [s] = await db
    .insert(sessions)
    .values({
      tokenHash: sha256(token),
      userId: u.id,
      mfaVerified: !needsMfa,
      ip,
      userAgent: userAgent?.slice(0, 300) ?? null,
      expiresAt: new Date(Date.now() + SESSION_TTL_HOURS * 3600_000),
    })
    .returning();
  await db.insert(loginHistory).values({ userId: u.id, email: e, success: true, reason: needsMfa ? "password_ok_mfa_pending" : "ok", ip, userAgent });
  return {
    token,
    sessionId: s.id,
    userId: u.id,
    role: u.role as Role,
    mfaPending: needsMfa,
    mfaEnrollRequired: !suspended && !u.mfaEnabled && (u.mfaRequired || u.role === "admin"),
  };
}

export interface SessionInfo {
  sessionId: string;
  userId: string;
  role: Role;
  mfaVerified: boolean;
  mfaEnabled: boolean;
  mfaEnrollRequired: boolean;
}

export async function resolveSession(db: Executor, token: string | undefined | null): Promise<SessionInfo | null> {
  if (!token) return null;
  const [r] = await db
    .select({ s: sessions, u: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, sha256(token)), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date())));
  if (!r || r.u.status !== "active") return null;
  const idleMs = Date.now() - r.s.lastSeenAt.getTime();
  if (idleMs > SESSION_IDLE_MINUTES * 60_000) {
    await db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, r.s.id));
    return null;
  }
  if (idleMs > 60_000) await db.update(sessions).set({ lastSeenAt: new Date() }).where(eq(sessions.id, r.s.id));
  const suspended = await mfaSuspended(db);
  return {
    sessionId: r.s.id,
    userId: r.u.id,
    role: r.u.role as Role,
    mfaVerified: r.s.mfaVerified || suspended,
    mfaEnabled: r.u.mfaEnabled,
    mfaEnrollRequired: !suspended && !r.u.mfaEnabled && (r.u.mfaRequired || r.u.role === "admin"),
  };
}

export async function verifyMfaForSession(db: Executor, sessionId: string, code: string): Promise<void> {
  const [r] = await db.select({ s: sessions, u: users }).from(sessions).innerJoin(users, eq(users.id, sessions.userId)).where(eq(sessions.id, sessionId));
  if (!r || r.s.revokedAt) throw forbidden();
  await rateLimit(db, `mfa:${r.u.id}`, 8, 600);
  const secret = decryptField(r.u.mfaSecretEnc);
  if (!secret || !r.u.mfaEnabled || !verifyTotp(secret, code)) {
    await db.insert(loginHistory).values({ userId: r.u.id, email: r.u.email, success: false, reason: "mfa_failed", ip: r.s.ip, userAgent: r.s.userAgent });
    throw invalid("That code is not valid. Check your authenticator app and try again.");
  }
  await db.update(sessions).set({ mfaVerified: true }).where(eq(sessions.id, sessionId));
  await db.insert(loginHistory).values({ userId: r.u.id, email: r.u.email, success: true, reason: "mfa_ok", ip: r.s.ip, userAgent: r.s.userAgent });
}

export async function beginMfaEnrollment(db: Executor, userId: string): Promise<string> {
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  if (!u) throw notFound("User");
  if (u.mfaEnabled) throw invalid("MFA is already enabled.");
  const existing = decryptField(u.mfaSecretEnc);
  if (existing) return existing;
  const secret = generateTotpSecret();
  await db.update(users).set({ mfaSecretEnc: encryptField(secret) }).where(eq(users.id, userId));
  return secret;
}

export async function confirmMfaEnrollment(db: Executor, userId: string, sessionId: string, code: string): Promise<void> {
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  const secret = decryptField(u?.mfaSecretEnc);
  if (!u || !secret) throw invalid("Start MFA setup first.");
  await rateLimit(db, `mfa-enroll:${userId}`, 8, 600);
  if (!verifyTotp(secret, code)) throw invalid("That code is not valid. Make sure your device clock is correct.");
  await db.update(users).set({ mfaEnabled: true }).where(eq(users.id, userId));
  // Other sessions must re-authenticate with MFA.
  await db.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt), sql`${sessions.id} <> ${sessionId}`));
  await db.update(sessions).set({ mfaVerified: true }).where(eq(sessions.id, sessionId));
  await audit(db, null, { action: "user.mfa_enabled", targetType: "user", targetId: userId });
}

export async function disableMfa(db: Executor, actor: Actor, code: string): Promise<void> {
  const [u] = await db.select().from(users).where(eq(users.id, actor.userId));
  if (!u) throw notFound("User");
  if (u.mfaRequired || u.role === "admin") throw forbidden("MFA is mandatory for your role.");
  const secret = decryptField(u.mfaSecretEnc);
  if (!secret || !verifyTotp(secret, code)) throw invalid("That code is not valid.");
  await db.update(users).set({ mfaEnabled: false, mfaSecretEnc: null }).where(eq(users.id, u.id));
  await audit(db, actor, { action: "user.mfa_disabled", targetType: "user", targetId: u.id });
}

export async function requestPasswordReset(db: Executor, email: string, ip: string | null): Promise<string | null> {
  const e = email.trim().toLowerCase();
  await rateLimit(db, `reset:ip:${ip ?? "unknown"}`, 10, 3600);
  await rateLimit(db, `reset:email:${e}`, 3, 3600);
  const [u] = await db.select().from(users).where(sql`lower(${users.email}) = ${e}`);
  if (!u || u.status !== "active") return null; // do not disclose account existence
  const token = randomToken();
  await db.insert(passwordResets).values({ tokenHash: sha256(token), userId: u.id, expiresAt: new Date(Date.now() + RESET_TTL_MINUTES * 60_000) });
  const url = `${appUrl()}/reset/${token}`;
  if (!process.env.RESEND_API_KEY) console.info(`[mail:dev] password reset for ${e}: ${url}`);
  else {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM || "Investors Circle <no-reply@example.com>",
        to: [e],
        subject: "Reset your Investors Circle password",
        text: `Use this link within ${RESET_TTL_MINUTES} minutes to reset your password: ${url}\nIf you did not request this, ignore this email.`,
      }),
    });
  }
  return url;
}

export async function resetPassword(db: Executor, token: string, password: string): Promise<void> {
  const [r] = await db
    .select()
    .from(passwordResets)
    .where(and(eq(passwordResets.tokenHash, sha256(token)), isNull(passwordResets.usedAt), gt(passwordResets.expiresAt, new Date())));
  if (!r) throw invalid("This reset link is invalid or has expired.");
  const errs = passwordPolicyErrors(password);
  if (errs.length) throw invalid(`Password must contain ${errs.join(", ")}.`);
  await db.update(passwordResets).set({ usedAt: new Date() }).where(eq(passwordResets.id, r.id));
  await db.update(users).set({ passwordHash: await hashPassword(password), failedLogins: 0, lockedUntil: null }).where(eq(users.id, r.userId));
  await db.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.userId, r.userId), isNull(sessions.revokedAt)));
  await audit(db, null, { action: "user.password_reset", targetType: "user", targetId: r.userId });
}

export async function changePassword(db: Executor, actor: Actor, current: string, next: string): Promise<void> {
  const [u] = await db.select().from(users).where(eq(users.id, actor.userId));
  if (!u || !(await verifyPassword(current, u.passwordHash))) throw invalid("Current password is incorrect.");
  const errs = passwordPolicyErrors(next);
  if (errs.length) throw invalid(`Password must contain ${errs.join(", ")}.`);
  await db.update(users).set({ passwordHash: await hashPassword(next) }).where(eq(users.id, u.id));
  await db
    .update(sessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(sessions.userId, u.id), isNull(sessions.revokedAt), sql`${sessions.id} <> ${actor.sessionId ?? null}`));
  await audit(db, actor, { action: "user.password_changed", targetType: "user", targetId: u.id });
}

export async function logout(db: Executor, sessionId: string) {
  await db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, sessionId));
}

export async function revokeSession(db: Executor, actor: Actor, sessionId: string) {
  const [s] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
  if (!s) throw notFound("Session");
  if (s.userId !== actor.userId) requirePermission(actor, "users.manage");
  await db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, sessionId));
  await audit(db, actor, { action: "session.revoked", targetType: "session", targetId: sessionId, changes: { userId: s.userId } });
}

export async function listSessions(db: Executor, userId: string) {
  return db
    .select({ id: sessions.id, ip: sessions.ip, userAgent: sessions.userAgent, createdAt: sessions.createdAt, lastSeenAt: sessions.lastSeenAt, expiresAt: sessions.expiresAt })
    .from(sessions)
    .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date())))
    .orderBy(desc(sessions.lastSeenAt));
}

export async function listLoginHistory(db: Executor, userId: string, limit = 25) {
  return db.select().from(loginHistory).where(eq(loginHistory.userId, userId)).orderBy(desc(loginHistory.createdAt)).limit(limit);
}

/** Deactivation revokes every session immediately; access checks also reject non-active users. */
export async function setUserStatus(db: Executor, actor: Actor, userId: string, status: "active" | "deactivated", reason: string) {
  requirePermission(actor, "users.manage");
  if (userId === actor.userId) throw invalid("You cannot change your own status.");
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  if (!u) throw notFound("User");
  if (u.status === "invited" && status === "active") throw invalid("The user must accept their invitation first.");
  await db.update(users).set({ status, updatedAt: new Date() }).where(eq(users.id, userId));
  if (status === "deactivated") {
    await db.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
  }
  await audit(db, actor, { action: `user.${status}`, targetType: "user", targetId: userId, reason, changes: { before: { status: u.status }, after: { status } } });
}

export async function resetUserMfa(db: Executor, actor: Actor, userId: string, reason: string) {
  requirePermission(actor, "users.manage");
  await db.update(users).set({ mfaEnabled: false, mfaSecretEnc: null }).where(eq(users.id, userId));
  await db.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
  await audit(db, actor, { action: "user.mfa_reset", targetType: "user", targetId: userId, reason });
}
