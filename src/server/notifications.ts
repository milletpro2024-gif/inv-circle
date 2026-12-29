/**
 * Event-driven notifications via a transactional outbox.
 * Business transactions call emit() inside their DB transaction; a scheduled
 * dispatcher fans events out to recipients and channels. Unique event keys
 * (and a unique (event_key, user, channel) index) prevent duplicate sends.
 * External channels (email/WhatsApp/SMS) never carry financial amounts.
 */
import { and, eq, inArray, isNull, lte, or, sql, desc } from "drizzle-orm";
import type { Executor } from "@/db/client";
import {
  coordinatorAssignments,
  investorMemberships,
  notificationPreferences,
  notifications,
  outboxEvents,
  users,
} from "@/db/schema";
import { today } from "@/domain/dates";
import { rows } from "./ids";

export type EventType =
  | "investor.onboarded"
  | "agreement.approved"
  | "agreement.signed"
  | "agreement.maturing"
  | "agreement.renewed"
  | "agreement.settled"
  | "disbursement.posted"
  | "payment.posted"
  | "payment.reversed"
  | "rate.changed"
  | "instalment.upcoming"
  | "instalment.overdue"
  | "statement.ready"
  | "document.added"
  | "coordinator.reassigned"
  | "ticket.updated"
  | "message.received"
  | "approval.pending"
  | "approval.decided"
  | "task.assigned";

export const EVENT_LABELS: Record<EventType, string> = {
  "investor.onboarded": "Onboarding",
  "agreement.approved": "Agreement approved",
  "agreement.signed": "Agreement signed",
  "agreement.maturing": "Maturity reminders",
  "agreement.renewed": "Renewals",
  "agreement.settled": "Settlement",
  "disbursement.posted": "Capital receipt verified",
  "payment.posted": "Repayment verified",
  "payment.reversed": "Payment reversal",
  "rate.changed": "Rate changes",
  "instalment.upcoming": "Upcoming dues",
  "instalment.overdue": "Overdue payments",
  "statement.ready": "Statements",
  "document.added": "Document changes",
  "coordinator.reassigned": "Coordinator reassignment",
  "ticket.updated": "Support tickets",
  "message.received": "Messages",
  "approval.pending": "Approvals awaiting you",
  "approval.decided": "Approval decisions",
  "task.assigned": "Tasks",
};

export type Channel = "in_app" | "email" | "whatsapp" | "sms";
export const CHANNELS: Channel[] = ["in_app", "email", "whatsapp", "sms"];

export interface EventPayload {
  investorId?: string | null;
  agreementId?: string | null;
  /** Explicit recipients (in addition to role-derived ones). */
  userIds?: string[];
  /** Audience: investor members, assigned coordinators, admins (all or with a permission). */
  audience?: ("investor" | "coordinators" | "admins")[];
  title: string;
  /** In-app body; may include amounts (shown only to authorised, signed-in users). */
  body: string;
  link?: string;
  /** Link per audience (investor portal vs. admin console). */
  links?: Partial<Record<"investor" | "coordinators" | "admins", string>>;
  excludeUserId?: string | null;
}

export async function emit(db: Executor, type: EventType, eventKey: string, payload: EventPayload): Promise<void> {
  await db
    .insert(outboxEvents)
    .values({ eventKey: `${type}:${eventKey}`, type, payload })
    .onConflictDoNothing({ target: outboxEvents.eventKey });
}

const DEFAULT_CHANNELS: Record<Channel, boolean> = { in_app: true, email: true, whatsapp: false, sms: false };

async function recipients(db: Executor, p: EventPayload): Promise<{ userId: string; audience: "investor" | "coordinators" | "admins" | "direct" }[]> {
  const out = new Map<string, "investor" | "coordinators" | "admins" | "direct">();
  for (const id of p.userIds ?? []) out.set(id, "direct");
  const aud = p.audience ?? [];
  if (p.investorId && aud.includes("investor")) {
    const m = await db
      .select({ userId: investorMemberships.userId })
      .from(investorMemberships)
      .innerJoin(users, eq(users.id, investorMemberships.userId))
      .where(and(eq(investorMemberships.investorId, p.investorId), eq(investorMemberships.status, "active"), eq(users.status, "active")));
    m.forEach((r) => out.set(r.userId, "investor"));
  }
  if (p.investorId && aud.includes("coordinators")) {
    const d = today();
    const c = await db
      .select({ userId: coordinatorAssignments.coordinatorId })
      .from(coordinatorAssignments)
      .innerJoin(users, eq(users.id, coordinatorAssignments.coordinatorId))
      .where(
        and(
          eq(coordinatorAssignments.investorId, p.investorId),
          lte(coordinatorAssignments.effectiveFrom, d),
          or(isNull(coordinatorAssignments.effectiveTo), sql`${coordinatorAssignments.effectiveTo} > ${d}`),
          isNull(coordinatorAssignments.endedAt),
          eq(users.status, "active"),
        ),
      );
    c.forEach((r) => out.set(r.userId, "coordinators"));
  }
  if (aud.includes("admins")) {
    const a = await db.select({ userId: users.id }).from(users).where(and(eq(users.role, "admin"), eq(users.status, "active")));
    a.forEach((r) => out.set(r.userId, "admins"));
  }
  if (p.excludeUserId) out.delete(p.excludeUserId);
  return [...out].map(([userId, audience]) => ({ userId, audience }));
}

/** Claim and fan out pending outbox events. Bounded and idempotent. */
export async function processOutbox(db: Executor, limit = 50): Promise<{ processed: number; failed: number }> {
  const claimed = rows<{ id: string; type: string; event_key: string; payload: EventPayload; attempts: number }>(
    await db.execute(sql`
      update outbox_events set status = 'processing', locked_until = now() + interval '2 minutes', attempts = attempts + 1
      where id in (
        select id from outbox_events
        where (status = 'pending' and next_attempt_at <= now()) or (status = 'processing' and locked_until < now())
        order by created_at limit ${limit} for update skip locked)
      returning id, type, event_key, payload, attempts`),
  );
  let processed = 0;
  let failed = 0;
  for (const ev of claimed) {
    try {
      const rcpts = await recipients(db, ev.payload);
      const ids = rcpts.map((r) => r.userId);
      const prefs = ids.length
        ? await db.select().from(notificationPreferences).where(and(inArray(notificationPreferences.userId, ids), eq(notificationPreferences.eventType, ev.type)))
        : [];
      const userRows = ids.length ? await db.select({ id: users.id, phone: users.phone }).from(users).where(inArray(users.id, ids)) : [];
      for (const r of rcpts) {
        for (const ch of CHANNELS) {
          const pref = prefs.find((p) => p.userId === r.userId && p.channel === ch);
          const enabled = pref ? pref.enabled : DEFAULT_CHANNELS[ch];
          if (!enabled) continue;
          if ((ch === "whatsapp" || ch === "sms") && !userRows.find((u) => u.id === r.userId)?.phone) continue;
          const link = (r.audience !== "direct" ? ev.payload.links?.[r.audience] : undefined) ?? ev.payload.link ?? null;
          const external = ch !== "in_app";
          await db
            .insert(notifications)
            .values({
              userId: r.userId,
              eventKey: ev.event_key,
              channel: ch,
              template: ev.type,
              title: ev.payload.title,
              body: external ? `You have a new update on Investors Circle: ${ev.payload.title}. Please sign in to view the details.` : ev.payload.body,
              link,
              status: ch === "in_app" ? "delivered" : "queued",
              sentAt: ch === "in_app" ? new Date() : null,
            })
            .onConflictDoNothing();
        }
      }
      await db.update(outboxEvents).set({ status: "done", processedAt: new Date(), lockedUntil: null, lastError: null }).where(eq(outboxEvents.id, ev.id));
      processed++;
    } catch (e) {
      failed++;
      const dead = ev.attempts >= 5;
      await db
        .update(outboxEvents)
        .set({
          status: dead ? "dead" : "pending",
          lockedUntil: null,
          lastError: String((e as Error).message).slice(0, 500),
          nextAttemptAt: new Date(Date.now() + 2 ** ev.attempts * 60_000),
        })
        .where(eq(outboxEvents.id, ev.id));
    }
  }
  return { processed, failed };
}

// ─── Channel providers ───
async function sendEmail(to: string, subject: string, text: string): Promise<string> {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.info(`[mail:dev] to=${to} subject="${subject}"`);
    return "dev-log";
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: process.env.EMAIL_FROM || "Investors Circle <no-reply@example.com>", to: [to], subject, text }),
  });
  if (!res.ok) throw new Error(`Email provider error ${res.status}`);
  const j = (await res.json()) as { id?: string };
  return j.id ?? "sent";
}

async function sendWhatsApp(phone: string, template: string): Promise<string> {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneId) return "skipped:not_configured";
  const approved = (process.env.WHATSAPP_APPROVED_TEMPLATES || "account_update").split(",");
  const name = approved.includes(template) ? template : approved[0];
  const res = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: phone.replace(/[^\d]/g, ""), type: "template", template: { name, language: { code: "en" } } }),
  });
  if (!res.ok) throw new Error(`WhatsApp provider error ${res.status}`);
  return "sent";
}

/** Deliver queued external notifications with retry/backoff. */
export async function dispatchNotifications(db: Executor, limit = 50): Promise<{ sent: number; failed: number; skipped: number }> {
  const queued = rows<{ id: string; user_id: string; channel: string; title: string; body: string; attempts: number; template: string }>(
    await db.execute(sql`
      update notifications set attempts = attempts + 1, next_attempt_at = now() + interval '5 minutes'
      where id in (select id from notifications where status = 'queued' and next_attempt_at <= now() order by created_at limit ${limit} for update skip locked)
      returning id, user_id, channel, title, body, attempts, template`),
  );
  let sent = 0,
    failed = 0,
    skipped = 0;
  for (const n of queued) {
    const [u] = await db.select({ email: users.email, phone: users.phone, status: users.status }).from(users).where(eq(users.id, n.user_id));
    try {
      if (!u || u.status !== "active") {
        await db.update(notifications).set({ status: "skipped", lastError: "recipient inactive" }).where(eq(notifications.id, n.id));
        skipped++;
        continue;
      }
      let providerId = "";
      if (n.channel === "email") providerId = await sendEmail(u.email, `Investors Circle: ${n.title}`, n.body);
      else if (n.channel === "whatsapp") providerId = await sendWhatsApp(u.phone ?? "", "account_update");
      else providerId = "skipped:sms_not_configured";
      const isSkip = providerId.startsWith("skipped");
      await db
        .update(notifications)
        .set({ status: isSkip ? "skipped" : "sent", providerId, sentAt: new Date(), lastError: null })
        .where(eq(notifications.id, n.id));
      if (isSkip) skipped++;
      else sent++;
    } catch (e) {
      failed++;
      await db
        .update(notifications)
        .set({
          status: n.attempts >= 5 ? "failed" : "queued",
          lastError: String((e as Error).message).slice(0, 300),
          nextAttemptAt: new Date(Date.now() + 2 ** n.attempts * 60_000),
        })
        .where(eq(notifications.id, n.id));
    }
  }
  return { sent, failed, skipped };
}

export async function listInApp(db: Executor, userId: string, limit = 30) {
  return db
    .select()
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.channel, "in_app")))
    .orderBy(desc(notifications.createdAt))
    .limit(limit);
}

export async function unreadCount(db: Executor, userId: string): Promise<number> {
  const r = rows<{ n: number }>(
    await db.execute(sql`select count(*)::int as n from notifications where user_id = ${userId} and channel = 'in_app' and read_at is null`),
  );
  return r[0]?.n ?? 0;
}

export async function markAllRead(db: Executor, userId: string) {
  await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(and(eq(notifications.userId, userId), eq(notifications.channel, "in_app"), isNull(notifications.readAt)));
}
