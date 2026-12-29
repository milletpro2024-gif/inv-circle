/**
 * Relationship operations: in-platform messaging (incl. meeting, clarification
 * and document requests), support tickets with SLA/escalation, and tasks.
 * Internal messages and notes are never returned to investor users.
 */
import { and, asc, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { Executor } from "@/db/client";
import { coordinatorAssignments, investors, messageThreads, messages, settings, supportTickets, tasks, ticketMessages, users } from "@/db/schema";
import { isBizDate, today } from "@/domain/dates";
import { audit } from "./audit";
import { forbidden, invalid, notFound } from "./errors";
import { nextCode } from "./ids";
import { emit } from "./notifications";
import { type Actor, assertInvestorAccess, can, investorScope, membershipFor, requirePermission } from "./rbac";

export const THREAD_KINDS = { message: "Message", meeting_request: "Meeting request", clarification: "Clarification", document_request: "Document request" } as const;
export const TICKET_CATEGORIES = { statement: "Statements", payment: "Payments", agreement: "Agreements", documents: "Documents", account: "Account & access", other: "Other" } as const;
export const PRIORITIES = ["low", "normal", "high", "urgent"] as const;

function assertCanMessage(actor: Actor, investorId: string) {
  requirePermission(actor, "messages.use");
  if (actor.role === "user" && !membershipFor(actor, investorId)?.canMessage) throw forbidden("Your membership does not permit messaging.");
}

const portalLink = (investor: boolean, path: string) => (investor ? `/portal/${path}` : `/coordinator/${path}`);

export async function listThreads(db: Executor, actor: Actor, investorId?: string) {
  requirePermission(actor, "messages.use");
  const scope = await investorScope(db, actor);
  const conds = [];
  if (scope !== "all") conds.push(scope.length ? inArray(messageThreads.investorId, scope) : sql`false`);
  if (investorId) conds.push(eq(messageThreads.investorId, investorId));
  return db
    .select({
      t: messageThreads,
      investorName: investors.legalName,
      lastBody: sql<string>`(select m.body from messages m where m.thread_id = "message_threads"."id" ${actor.role === "user" ? sql`and m.internal = false` : sql``} order by m.created_at desc limit 1)`,
      count: sql<number>`(select count(*)::int from messages m where m.thread_id = "message_threads"."id" ${actor.role === "user" ? sql`and m.internal = false` : sql``})`,
    })
    .from(messageThreads)
    .innerJoin(investors, eq(investors.id, messageThreads.investorId))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(messageThreads.lastMessageAt))
    .limit(200);
}

export async function getThread(db: Executor, actor: Actor, threadId: string) {
  const [t] = await db.select().from(messageThreads).where(eq(messageThreads.id, threadId));
  if (!t) throw notFound("Conversation");
  await assertInvestorAccess(db, actor, t.investorId);
  const msgs = await db
    .select({ m: messages, author: users.name, authorRole: users.role })
    .from(messages)
    .innerJoin(users, eq(users.id, messages.authorId))
    .where(and(eq(messages.threadId, threadId), actor.role === "user" ? eq(messages.internal, false) : sql`true`))
    .orderBy(asc(messages.createdAt));
  return { thread: t, messages: msgs };
}

export async function createThread(
  db: Executor,
  actor: Actor,
  input: { investorId: string; kind: keyof typeof THREAD_KINDS; subject: string; body: string; meetingAt?: string | null },
) {
  await assertInvestorAccess(db, actor, input.investorId);
  assertCanMessage(actor, input.investorId);
  if (!THREAD_KINDS[input.kind]) throw invalid("Unknown conversation type.");
  if (!input.subject.trim() || !input.body.trim()) throw invalid("Subject and message are required.");
  const [t] = await db
    .insert(messageThreads)
    .values({ investorId: input.investorId, kind: input.kind, subject: input.subject.trim().slice(0, 200), createdBy: actor.userId, meetingAt: input.meetingAt ? new Date(input.meetingAt) : null })
    .returning();
  await db.insert(messages).values({ threadId: t.id, authorId: actor.userId, body: input.body.trim().slice(0, 5000) });
  await emit(db, "message.received", `${t.id}:0`, {
    investorId: input.investorId,
    audience: actor.role === "user" ? ["coordinators"] : ["investor"],
    excludeUserId: actor.userId,
    title: `${THREAD_KINDS[input.kind]}: ${t.subject}`,
    body: `${actor.name}: ${input.body.trim().slice(0, 200)}`,
    links: { investor: `/portal/coordinator?thread=${t.id}`, coordinators: `/coordinator/communication?thread=${t.id}` },
  });
  return t;
}

export async function postMessage(db: Executor, actor: Actor, threadId: string, body: string, internal = false) {
  const { thread } = await getThread(db, actor, threadId);
  assertCanMessage(actor, thread.investorId);
  if (internal && actor.role === "user") throw forbidden();
  if (!body.trim()) throw invalid("Message cannot be empty.");
  const [m] = await db.insert(messages).values({ threadId, authorId: actor.userId, body: body.trim().slice(0, 5000), internal }).returning();
  await db.update(messageThreads).set({ lastMessageAt: new Date(), status: "open" }).where(eq(messageThreads.id, threadId));
  if (!internal) {
    await emit(db, "message.received", `${threadId}:${m.id}`, {
      investorId: thread.investorId,
      audience: actor.role === "user" ? ["coordinators"] : ["investor"],
      excludeUserId: actor.userId,
      title: `New message: ${thread.subject}`,
      body: `${actor.name}: ${body.trim().slice(0, 200)}`,
      links: { investor: `/portal/coordinator?thread=${threadId}`, coordinators: `/coordinator/communication?thread=${threadId}` },
    });
  }
  return m;
}

export async function closeThread(db: Executor, actor: Actor, threadId: string) {
  const { thread } = await getThread(db, actor, threadId);
  await db.update(messageThreads).set({ status: thread.status === "open" ? "closed" : "open" }).where(eq(messageThreads.id, threadId));
}

// ─── Tickets ───

async function slaHours(db: Executor, priority: string): Promise<number> {
  const [s] = await db.select().from(settings).where(eq(settings.key, "tickets.slaHours"));
  const map = (s?.value as Record<string, number>) ?? { low: 72, normal: 48, high: 24, urgent: 8 };
  return map[priority] ?? 48;
}

export async function createTicket(
  db: Executor,
  actor: Actor,
  input: { investorId: string; category: keyof typeof TICKET_CATEGORIES; priority: (typeof PRIORITIES)[number]; subject: string; body: string },
) {
  await assertInvestorAccess(db, actor, input.investorId);
  if (!can(actor, "tickets.create") && !can(actor, "tickets.manage")) throw forbidden();
  if (!TICKET_CATEGORIES[input.category] || !PRIORITIES.includes(input.priority)) throw invalid("Choose a category and priority.");
  if (!input.subject.trim() || !input.body.trim()) throw invalid("Subject and description are required.");
  const d = today();
  const [primary] = await db
    .select({ id: coordinatorAssignments.coordinatorId })
    .from(coordinatorAssignments)
    .where(and(eq(coordinatorAssignments.investorId, input.investorId), eq(coordinatorAssignments.assignmentRole, "primary"), sql`${coordinatorAssignments.effectiveFrom} <= ${d}`, sql`(${coordinatorAssignments.effectiveTo} is null or ${coordinatorAssignments.effectiveTo} > ${d})`, sql`${coordinatorAssignments.endedAt} is null`));
  const code = await nextCode(db, "TKT");
  const hours = await slaHours(db, input.priority);
  const [t] = await db
    .insert(supportTickets)
    .values({
      code,
      investorId: input.investorId,
      category: input.category,
      priority: input.priority,
      subject: input.subject.trim().slice(0, 200),
      assignedTo: primary?.id ?? null,
      createdBy: actor.userId,
      slaDueAt: new Date(Date.now() + hours * 3600_000),
    })
    .returning();
  await db.insert(ticketMessages).values({ ticketId: t.id, authorId: actor.userId, body: input.body.trim().slice(0, 5000) });
  await audit(db, actor, { action: "ticket.created", targetType: "ticket", targetId: t.id, investorId: input.investorId, changes: { code, category: input.category, priority: input.priority } });
  await emit(db, "ticket.updated", `${t.id}:created`, {
    investorId: input.investorId,
    audience: primary ? [] : ["admins"],
    userIds: primary ? [primary.id] : [],
    excludeUserId: actor.userId,
    title: `New ticket ${code}: ${t.subject}`,
    body: `${actor.name} opened a ${input.priority} ${TICKET_CATEGORIES[input.category].toLowerCase()} ticket.`,
    link: `/coordinator/queries?ticket=${t.id}`,
  });
  return t;
}

export async function listTickets(db: Executor, actor: Actor, f: { status?: string; investorId?: string; assignedToMe?: boolean } = {}) {
  const scope = await investorScope(db, actor);
  const conds = [];
  if (scope !== "all") conds.push(scope.length ? inArray(supportTickets.investorId, scope) : sql`false`);
  if (f.status === "open") conds.push(inArray(supportTickets.status, ["open", "in_progress", "awaiting_user"]));
  else if (f.status) conds.push(eq(supportTickets.status, f.status));
  if (f.investorId) conds.push(eq(supportTickets.investorId, f.investorId));
  if (f.assignedToMe) conds.push(eq(supportTickets.assignedTo, actor.userId));
  return db
    .select({ t: supportTickets, investorName: investors.legalName, assignee: users.name })
    .from(supportTickets)
    .innerJoin(investors, eq(investors.id, supportTickets.investorId))
    .leftJoin(users, eq(users.id, supportTickets.assignedTo))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(supportTickets.updatedAt))
    .limit(300);
}

export async function getTicket(db: Executor, actor: Actor, ticketId: string) {
  const [t] = await db.select().from(supportTickets).where(eq(supportTickets.id, ticketId));
  if (!t) throw notFound("Ticket");
  await assertInvestorAccess(db, actor, t.investorId);
  const msgs = await db
    .select({ m: ticketMessages, author: users.name, authorRole: users.role })
    .from(ticketMessages)
    .innerJoin(users, eq(users.id, ticketMessages.authorId))
    .where(and(eq(ticketMessages.ticketId, ticketId), actor.role === "user" ? eq(ticketMessages.internal, false) : sql`true`))
    .orderBy(asc(ticketMessages.createdAt));
  return { ticket: t, messages: msgs };
}

export async function replyTicket(db: Executor, actor: Actor, ticketId: string, body: string, internal = false) {
  const { ticket } = await getTicket(db, actor, ticketId);
  if (internal && actor.role === "user") throw forbidden();
  if (!body.trim()) throw invalid("Reply cannot be empty.");
  await db.insert(ticketMessages).values({ ticketId, authorId: actor.userId, body: body.trim().slice(0, 5000), internal });
  const nextStatus = actor.role === "user" ? (ticket.status === "awaiting_user" || ticket.status === "resolved" ? "open" : ticket.status) : internal ? ticket.status : "awaiting_user";
  await db.update(supportTickets).set({ status: nextStatus, updatedAt: new Date() }).where(eq(supportTickets.id, ticketId));
  if (!internal) {
    await emit(db, "ticket.updated", `${ticketId}:${Date.now()}`, {
      investorId: ticket.investorId,
      audience: actor.role === "user" ? [] : ["investor"],
      userIds: actor.role === "user" && ticket.assignedTo ? [ticket.assignedTo] : [],
      excludeUserId: actor.userId,
      title: `Ticket ${ticket.code} updated`,
      body: `${actor.name} replied: ${body.trim().slice(0, 160)}`,
      links: { investor: `/portal/support?ticket=${ticketId}` },
      link: `/coordinator/queries?ticket=${ticketId}`,
    });
  }
}

export async function updateTicket(db: Executor, actor: Actor, ticketId: string, patch: { status?: string; priority?: string; assignedTo?: string | null; escalate?: boolean }) {
  requirePermission(actor, "tickets.manage");
  const { ticket } = await getTicket(db, actor, ticketId);
  const set: Partial<typeof supportTickets.$inferInsert> = { updatedAt: new Date() };
  if (patch.status) {
    if (!["open", "in_progress", "awaiting_user", "resolved", "closed"].includes(patch.status)) throw invalid("Invalid status.");
    set.status = patch.status;
    if (patch.status === "resolved") set.resolvedAt = new Date();
  }
  if (patch.priority) set.priority = patch.priority;
  if (patch.assignedTo !== undefined) {
    if (actor.role !== "admin") throw forbidden("Only admins can reassign tickets.");
    set.assignedTo = patch.assignedTo;
  }
  if (patch.escalate) {
    set.escalatedAt = new Date();
    set.priority = "high";
    await emit(db, "ticket.updated", `${ticketId}:escalated:${Date.now()}`, {
      audience: ["admins"],
      investorId: ticket.investorId,
      title: `Ticket ${ticket.code} escalated`,
      body: `${actor.name} escalated: ${ticket.subject}`,
      link: `/admin/communication?ticket=${ticketId}`,
    });
  }
  await db.update(supportTickets).set(set).where(eq(supportTickets.id, ticketId));
  await audit(db, actor, { action: "ticket.updated", targetType: "ticket", targetId: ticketId, investorId: ticket.investorId, changes: { before: { status: ticket.status, priority: ticket.priority, assignedTo: ticket.assignedTo }, after: patch } });
  if (patch.status === "resolved") {
    await emit(db, "ticket.updated", `${ticketId}:resolved`, {
      investorId: ticket.investorId,
      audience: ["investor"],
      title: `Ticket ${ticket.code} resolved`,
      body: `Your request "${ticket.subject}" was marked resolved. Reply to reopen it.`,
      links: { investor: `/portal/support?ticket=${ticketId}` },
    });
  }
}

// ─── Tasks ───

export async function createTask(
  db: Executor,
  actor: Actor,
  input: { title: string; detail?: string | null; kind: "task" | "follow_up" | "reminder" | "document_request"; investorId?: string | null; agreementId?: string | null; ownerId?: string | null; dueDate?: string | null },
) {
  requirePermission(actor, "tasks.manage");
  if (!input.title.trim()) throw invalid("Task title is required.");
  if (input.investorId) await assertInvestorAccess(db, actor, input.investorId);
  if (input.dueDate && !isBizDate(input.dueDate)) throw invalid("Invalid due date.");
  let owner = actor.userId;
  if (input.ownerId && input.ownerId !== actor.userId) {
    if (actor.role !== "admin") throw forbidden("Only admins can assign tasks to others.");
    owner = input.ownerId;
  }
  const [t] = await db
    .insert(tasks)
    .values({ title: input.title.trim().slice(0, 200), detail: input.detail?.slice(0, 2000) ?? null, kind: input.kind, investorId: input.investorId ?? null, agreementId: input.agreementId ?? null, ownerId: owner, createdBy: actor.userId, dueDate: input.dueDate ?? null })
    .returning();
  if (owner !== actor.userId) {
    await emit(db, "task.assigned", t.id, { userIds: [owner], title: `Task assigned: ${t.title}`, body: `${actor.name} assigned you a task${t.dueDate ? ` due ${t.dueDate}` : ""}.`, link: "/coordinator/tasks" });
  }
  return t;
}

export async function listTasks(db: Executor, actor: Actor, f: { status?: string; investorId?: string; kind?: string; all?: boolean } = {}) {
  requirePermission(actor, "tasks.manage");
  const conds = [];
  if (actor.role !== "admin" || !f.all) conds.push(eq(tasks.ownerId, actor.userId));
  if (f.status === "open") conds.push(inArray(tasks.status, ["open", "in_progress"]));
  else if (f.status) conds.push(eq(tasks.status, f.status));
  if (f.investorId) conds.push(eq(tasks.investorId, f.investorId));
  if (f.kind) conds.push(eq(tasks.kind, f.kind));
  const scope = await investorScope(db, actor);
  if (scope !== "all") conds.push(or(sql`${tasks.investorId} is null`, scope.length ? inArray(tasks.investorId, scope) : sql`false`));
  return db
    .select({ t: tasks, investorName: investors.legalName, owner: users.name })
    .from(tasks)
    .leftJoin(investors, eq(investors.id, tasks.investorId))
    .innerJoin(users, eq(users.id, tasks.ownerId))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(asc(sql`coalesce(${tasks.dueDate}, '9999-12-31')`), desc(tasks.createdAt))
    .limit(300);
}

export async function setTaskStatus(db: Executor, actor: Actor, taskId: string, status: "open" | "in_progress" | "done" | "cancelled") {
  requirePermission(actor, "tasks.manage");
  const [t] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!t) throw notFound("Task");
  if (t.ownerId !== actor.userId && actor.role !== "admin") throw notFound("Task");
  await db.update(tasks).set({ status, completedAt: status === "done" ? new Date() : null }).where(eq(tasks.id, taskId));
}

export async function coordinatorProfileFor(db: Executor, actor: Actor, investorId: string) {
  await assertInvestorAccess(db, actor, investorId);
  const d = today();
  return db
    .select({ id: users.id, name: users.name, email: users.email, phone: users.phone, title: users.title, role: coordinatorAssignments.assignmentRole, effectiveTo: coordinatorAssignments.effectiveTo })
    .from(coordinatorAssignments)
    .innerJoin(users, eq(users.id, coordinatorAssignments.coordinatorId))
    .where(
      and(
        eq(coordinatorAssignments.investorId, investorId),
        sql`${coordinatorAssignments.effectiveFrom} <= ${d}`,
        sql`(${coordinatorAssignments.effectiveTo} is null or ${coordinatorAssignments.effectiveTo} > ${d})`,
        sql`${coordinatorAssignments.endedAt} is null`,
        eq(users.status, "active"),
        ne(users.role, "user"),
      ),
    );
}
