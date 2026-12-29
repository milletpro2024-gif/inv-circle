/**
 * Investor records, coordinator assignments and internal relationship notes.
 */
import { z } from "zod";
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql, gt, lte } from "drizzle-orm";
import type { Executor } from "@/db/client";
import {
  businessEntities,
  coordinatorAssignments,
  investorEntities,
  investorMemberships,
  investorNotes,
  investorRepresentatives,
  investors,
  users,
} from "@/db/schema";
import { today, isBizDate, addDays } from "@/domain/dates";
import { audit, diff } from "./audit";
import { decryptField, encryptField } from "./crypto";
import { forbidden, invalid, notFound } from "./errors";
import { nextCode } from "./ids";
import { emit } from "./notifications";
import { createApprovalRequest } from "./approvals";
import { type Actor, assertInvestorAccess, can, investorScope, requirePermission } from "./rbac";

const optStr = (max = 200) => z.string().trim().max(max).optional().nullable().transform((v) => (v ? v : null));

export const investorInputSchema = z.object({
  kind: z.enum(["individual", "corporate"]),
  legalName: z.string().trim().min(2, "Legal name is required").max(200),
  organisation: optStr(),
  email: z.string().trim().toLowerCase().email("Enter a valid email"),
  phone: optStr(30),
  address: z
    .object({ line1: optStr(), line2: optStr(), city: optStr(80), state: optStr(80), postcode: optStr(20), country: optStr(80) })
    .partial()
    .optional(),
  idType: optStr(40),
  idNumber: optStr(40),
  bankName: optStr(120),
  bankIfsc: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, "IFSC must look like ABCD0123456")
    .optional()
    .nullable()
    .or(z.literal("").transform(() => null)),
  bankAccount: z
    .string()
    .trim()
    .regex(/^\d{6,20}$/, "Account number must be 6–20 digits")
    .optional()
    .nullable()
    .or(z.literal("").transform(() => null)),
  onboardingDate: z.string().refine(isBizDate, "Invalid date").optional().nullable(),
  defaultCurrency: z.string().default("INR"),
  entityIds: z.array(z.string().uuid()).default([]),
  representatives: z
    .array(z.object({ name: z.string().trim().min(1).max(120), designation: optStr(80), email: optStr(120), phone: optStr(30), isAuthorisedSignatory: z.boolean().default(false) }))
    .default([]),
  primaryCoordinatorId: z.string().uuid().optional().nullable(),
  note: optStr(2000),
});
export type InvestorInput = z.input<typeof investorInputSchema>;

export async function createInvestor(db: Executor, actor: Actor, raw: InvestorInput) {
  if (!can(actor, "investors.create") && !can(actor, "investors.draft")) throw forbidden();
  const input = investorInputSchema.parse(raw);
  const isDraft = !can(actor, "investors.create");
  if (input.kind === "corporate" && !input.organisation) throw invalid("Corporate investors need an organisation name.");
  const code = await nextCode(db, "INV");
  const [inv] = await db
    .insert(investors)
    .values({
      code,
      kind: input.kind,
      legalName: input.legalName,
      organisation: input.organisation,
      email: input.email,
      phone: input.phone,
      address: input.address ?? {},
      idType: input.idType,
      idNumberEnc: encryptField(input.idNumber),
      idNumberLast4: input.idNumber ? input.idNumber.slice(-4) : null,
      bankName: input.bankName,
      bankIfsc: input.bankIfsc ?? null,
      bankAccountEnc: encryptField(input.bankAccount ?? null),
      bankAccountLast4: input.bankAccount ? input.bankAccount.slice(-4) : null,
      onboardingDate: input.onboardingDate ?? today(),
      status: isDraft ? "pending_approval" : "active",
      defaultCurrency: input.defaultCurrency,
      createdBy: actor.userId,
    })
    .returning();
  for (const eid of input.entityIds) await db.insert(investorEntities).values({ investorId: inv.id, entityId: eid }).onConflictDoNothing();
  for (const r of input.representatives) await db.insert(investorRepresentatives).values({ ...r, investorId: inv.id });
  if (input.note) await db.insert(investorNotes).values({ investorId: inv.id, authorId: actor.userId, kind: "internal_note", body: input.note });

  if (isDraft) {
    // Coordinator drafts stay invisible to everyone but admins and the drafting coordinator until approved.
    await db.insert(coordinatorAssignments).values({
      investorId: inv.id,
      coordinatorId: actor.userId,
      assignmentRole: "primary",
      effectiveFrom: today(),
      reason: "Drafted by coordinator",
      assignedBy: actor.userId,
    });
    actor.assignedInvestorIds.push(inv.id);
    await createApprovalRequest(db, actor, {
      action: "investor_activate",
      targetType: "investor",
      targetId: inv.id,
      targetVersion: inv.version,
      investorId: inv.id,
      after: { code, legalName: inv.legalName, kind: inv.kind, email: inv.email },
      reason: `Onboard new investor ${inv.legalName}`,
    });
  } else if (input.primaryCoordinatorId) {
    await assignCoordinator(db, actor, { investorId: inv.id, coordinatorId: input.primaryCoordinatorId, role: "primary", effectiveFrom: today(), reason: "Initial assignment" });
  }
  await audit(db, actor, {
    action: isDraft ? "investor.drafted" : "investor.created",
    targetType: "investor",
    targetId: inv.id,
    investorId: inv.id,
    changes: { after: { code, legalName: inv.legalName, kind: inv.kind, status: inv.status } },
  });
  if (!isDraft) {
    await emit(db, "investor.onboarded", inv.id, {
      investorId: inv.id,
      audience: ["coordinators"],
      title: `Investor onboarded: ${inv.legalName}`,
      body: `${inv.code} ${inv.legalName} is now active.`,
      link: `/coordinator/investors/${inv.id}`,
    });
  }
  return inv;
}

export const investorUpdateSchema = investorInputSchema
  .pick({ legalName: true, organisation: true, email: true, phone: true, address: true, idType: true, idNumber: true, defaultCurrency: true, entityIds: true })
  .extend({ version: z.number().int() });

export async function updateInvestor(db: Executor, actor: Actor, investorId: string, raw: z.input<typeof investorUpdateSchema>) {
  requirePermission(actor, "investors.edit");
  await assertInvestorAccess(db, actor, investorId);
  const input = investorUpdateSchema.parse(raw);
  const [cur] = await db.select().from(investors).where(eq(investors.id, investorId));
  if (!cur) throw notFound("Investor");
  if (cur.version !== input.version) throw invalid("This investor was changed by someone else. Reload and try again.");
  const next = {
    legalName: input.legalName,
    organisation: input.organisation,
    email: input.email,
    phone: input.phone,
    address: input.address ?? {},
    idType: input.idType,
    ...(input.idNumber ? { idNumberEnc: encryptField(input.idNumber), idNumberLast4: input.idNumber.slice(-4) } : {}),
    defaultCurrency: input.defaultCurrency,
  };
  const d = diff(cur as unknown as Record<string, unknown>, next);
  await db.update(investors).set({ ...next, version: cur.version + 1, updatedAt: new Date() }).where(eq(investors.id, investorId));
  await db.delete(investorEntities).where(eq(investorEntities.investorId, investorId));
  for (const eid of input.entityIds) await db.insert(investorEntities).values({ investorId, entityId: eid }).onConflictDoNothing();
  await audit(db, actor, { action: "investor.updated", targetType: "investor", targetId: investorId, investorId, changes: d });
}

export async function requestBankDetailsChange(
  db: Executor,
  actor: Actor,
  investorId: string,
  input: { bankName: string; bankIfsc: string; bankAccount: string; reason: string; proofDocumentIds?: string[] },
) {
  if (!can(actor, "investors.edit") && !can(actor, "investors.draft")) throw forbidden();
  await assertInvestorAccess(db, actor, investorId);
  const parsed = investorInputSchema.pick({ bankName: true, bankIfsc: true, bankAccount: true }).parse(input);
  if (!parsed.bankAccount || !parsed.bankIfsc) throw invalid("Account number and IFSC are required.");
  const [cur] = await db.select().from(investors).where(eq(investors.id, investorId));
  if (!cur) throw notFound("Investor");
  return createApprovalRequest(db, actor, {
    action: "bank_details_change",
    targetType: "investor",
    targetId: investorId,
    targetVersion: cur.version,
    investorId,
    before: { bankName: cur.bankName, bankIfsc: cur.bankIfsc, bankAccountMasked: cur.bankAccountLast4 ? `••••${cur.bankAccountLast4}` : null },
    after: { bankName: parsed.bankName, bankIfsc: parsed.bankIfsc, bankAccountMasked: `••••${parsed.bankAccount.slice(-4)}`, bankAccountEnc: encryptField(parsed.bankAccount) },
    reason: input.reason,
    proofDocumentIds: input.proofDocumentIds,
  });
}

export async function setInvestorStatus(db: Executor, actor: Actor, investorId: string, status: "active" | "on_hold" | "inactive" | "closed", reason: string) {
  requirePermission(actor, "investors.edit");
  await assertInvestorAccess(db, actor, investorId);
  const [cur] = await db.select().from(investors).where(eq(investors.id, investorId));
  if (!cur) throw notFound("Investor");
  if (cur.status === "pending_approval" || cur.status === "draft") throw invalid("Approve the onboarding request first.");
  await db.update(investors).set({ status, version: cur.version + 1, updatedAt: new Date() }).where(eq(investors.id, investorId));
  await audit(db, actor, { action: "investor.status_changed", targetType: "investor", targetId: investorId, investorId, reason, changes: { before: { status: cur.status }, after: { status } } });
}

export interface ListInvestorsFilter {
  q?: string;
  status?: string;
  coordinatorId?: string;
  entityId?: string;
  kind?: string;
  page?: number;
  pageSize?: number;
  sort?: "name" | "code" | "created" | "status";
  dir?: "asc" | "desc";
}

export async function listInvestors(db: Executor, actor: Actor, f: ListInvestorsFilter = {}) {
  requirePermission(actor, "investors.view");
  const scope = await investorScope(db, actor);
  const conds = [];
  if (scope !== "all") conds.push(scope.length ? inArray(investors.id, scope) : sql`false`);
  if (actor.role === "user") conds.push(inArray(investors.status, ["active", "on_hold", "inactive", "closed"]));
  if (f.q) conds.push(or(ilike(investors.legalName, `%${f.q}%`), ilike(investors.code, `%${f.q}%`), ilike(investors.email, `%${f.q}%`), ilike(investors.organisation, `%${f.q}%`)));
  if (f.status) conds.push(eq(investors.status, f.status));
  if (f.kind) conds.push(eq(investors.kind, f.kind));
  if (f.entityId) conds.push(sql`exists (select 1 from investor_entities ie where ie.investor_id = "investors"."id" and ie.entity_id = ${f.entityId})`);
  if (f.coordinatorId) {
    const d = today();
    conds.push(sql`exists (select 1 from coordinator_assignments ca where ca.investor_id = "investors"."id" and ca.coordinator_id = ${f.coordinatorId}
      and ca.effective_from <= ${d} and (ca.effective_to is null or ca.effective_to > ${d}) and ca.ended_at is null)`);
  }
  const pageSize = Math.min(f.pageSize ?? 25, 200);
  const page = Math.max(f.page ?? 1, 1);
  const sortCol = { name: investors.legalName, code: investors.code, created: investors.createdAt, status: investors.status }[f.sort ?? "name"];
  const where = conds.length ? and(...conds) : undefined;
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(investors).where(where);
  const list = await db
    .select({
      id: investors.id,
      code: investors.code,
      kind: investors.kind,
      legalName: investors.legalName,
      organisation: investors.organisation,
      email: investors.email,
      status: investors.status,
      onboardingDate: investors.onboardingDate,
      defaultCurrency: investors.defaultCurrency,
      outstanding: sql<string>`(select coalesce(sum(l.credit - l.debit),0)::text from journal_lines l where l.investor_id = "investors"."id" and l.account_code = '2000')`,
      agreements: sql<number>`(select count(*)::int from funding_agreements a where a.investor_id = "investors"."id")`,
      primaryCoordinator: sql<string | null>`(select u.name from coordinator_assignments ca join users u on u.id = ca.coordinator_id
        where ca.investor_id = "investors"."id" and ca.assignment_role = 'primary' and ca.ended_at is null
        and ca.effective_from <= ${today()} and (ca.effective_to is null or ca.effective_to > ${today()}) limit 1)`,
    })
    .from(investors)
    .where(where)
    .orderBy(f.dir === "desc" ? desc(sortCol) : asc(sortCol))
    .limit(pageSize)
    .offset((page - 1) * pageSize);
  return { rows: list, total: n, page, pageSize };
}

/** Investor detail. Internal notes and unmasked identifiers are never returned to investor users. */
export async function getInvestor(db: Executor, actor: Actor, investorId: string) {
  requirePermission(actor, "investors.view");
  await assertInvestorAccess(db, actor, investorId);
  const [inv] = await db.select().from(investors).where(eq(investors.id, investorId));
  if (!inv) throw notFound("Investor");
  if (actor.role === "user" && !["active", "on_hold", "inactive", "closed"].includes(inv.status)) throw notFound("Investor");
  const reps = await db.select().from(investorRepresentatives).where(eq(investorRepresentatives.investorId, investorId));
  const entities = await db
    .select({ id: businessEntities.id, code: businessEntities.code, name: businessEntities.name })
    .from(investorEntities)
    .innerJoin(businessEntities, eq(businessEntities.id, investorEntities.entityId))
    .where(eq(investorEntities.investorId, investorId));
  const assignments = await assignmentsFor(db, investorId);
  const members = await db
    .select({ id: investorMemberships.id, userId: users.id, name: users.name, email: users.email, status: users.status, membershipRole: investorMemberships.membershipRole, membershipStatus: investorMemberships.status })
    .from(investorMemberships)
    .innerJoin(users, eq(users.id, investorMemberships.userId))
    .where(eq(investorMemberships.investorId, investorId));
  const { idNumberEnc, bankAccountEnc, ...safe } = inv;
  void idNumberEnc;
  void bankAccountEnc;
  const base = {
    ...safe,
    representatives: reps,
    entities,
    assignments: actor.role === "user" ? assignments.filter((a) => a.active) : assignments,
    members: actor.role === "user" ? members.filter((m) => m.membershipStatus === "active") : members,
  };
  if (actor.role === "user") return { ...base, notes: [] as Awaited<ReturnType<typeof listNotes>> };
  return { ...base, notes: await listNotes(db, investorId) };
}

/** Explicit, audited reveal of a protected identifier (admin only). */
export async function revealProtectedField(db: Executor, actor: Actor, investorId: string, field: "idNumber" | "bankAccount", reason: string) {
  requirePermission(actor, "investors.edit");
  await assertInvestorAccess(db, actor, investorId);
  const [inv] = await db.select().from(investors).where(eq(investors.id, investorId));
  if (!inv) throw notFound("Investor");
  await audit(db, actor, { action: "investor.protected_field_revealed", targetType: "investor", targetId: investorId, investorId, reason, changes: { field } });
  return decryptField(field === "idNumber" ? inv.idNumberEnc : inv.bankAccountEnc);
}

export async function assignmentsFor(db: Executor, investorId: string) {
  const d = today();
  const r = await db
    .select({
      id: coordinatorAssignments.id,
      coordinatorId: coordinatorAssignments.coordinatorId,
      name: users.name,
      email: users.email,
      phone: users.phone,
      title: users.title,
      role: coordinatorAssignments.assignmentRole,
      effectiveFrom: coordinatorAssignments.effectiveFrom,
      effectiveTo: coordinatorAssignments.effectiveTo,
      endedAt: coordinatorAssignments.endedAt,
      reason: coordinatorAssignments.reason,
      userStatus: users.status,
    })
    .from(coordinatorAssignments)
    .innerJoin(users, eq(users.id, coordinatorAssignments.coordinatorId))
    .where(eq(coordinatorAssignments.investorId, investorId))
    .orderBy(desc(coordinatorAssignments.effectiveFrom));
  return r.map((a) => ({
    ...a,
    active: !a.endedAt && a.effectiveFrom <= d && (!a.effectiveTo || a.effectiveTo > d) && a.userStatus === "active",
  }));
}

export const assignSchema = z.object({
  investorId: z.string().uuid(),
  coordinatorId: z.string().uuid(),
  role: z.enum(["primary", "secondary", "temporary"]),
  effectiveFrom: z.string().refine(isBizDate, "Invalid date"),
  effectiveTo: z.string().refine(isBizDate, "Invalid date").optional().nullable(),
  reason: z.string().trim().min(3, "Give a reason for the assignment"),
});

/**
 * Admin assigns/reassigns coordinators with effective dates. A new primary or
 * secondary assignment closes the previous one on its effective date; access
 * follows the effective window automatically.
 */
export async function assignCoordinator(db: Executor, actor: Actor, raw: z.input<typeof assignSchema>) {
  requirePermission(actor, "assignments.manage");
  const input = assignSchema.parse(raw);
  await assertInvestorAccess(db, actor, input.investorId);
  const [coord] = await db.select().from(users).where(eq(users.id, input.coordinatorId));
  if (!coord || coord.role !== "coordinator") throw invalid("Choose an active coordinator.");
  if (coord.status !== "active") throw invalid("This coordinator is not active.");
  if (input.role === "temporary" && !input.effectiveTo) throw invalid("Temporary coverage needs an end date.");
  if (input.effectiveTo && input.effectiveTo <= input.effectiveFrom) throw invalid("End date must be after the start date.");
  const previous = await db
    .select()
    .from(coordinatorAssignments)
    .where(
      and(
        eq(coordinatorAssignments.investorId, input.investorId),
        eq(coordinatorAssignments.assignmentRole, input.role),
        isNull(coordinatorAssignments.endedAt),
        or(isNull(coordinatorAssignments.effectiveTo), gt(coordinatorAssignments.effectiveTo, input.effectiveFrom)),
      ),
    );
  if (input.role !== "temporary") {
    for (const p of previous) {
      if (p.effectiveFrom >= input.effectiveFrom) {
        await db.update(coordinatorAssignments).set({ endedAt: new Date(), effectiveTo: p.effectiveFrom }).where(eq(coordinatorAssignments.id, p.id));
      } else {
        await db.update(coordinatorAssignments).set({ effectiveTo: input.effectiveFrom }).where(eq(coordinatorAssignments.id, p.id));
      }
    }
  }
  const [a] = await db
    .insert(coordinatorAssignments)
    .values({
      investorId: input.investorId,
      coordinatorId: input.coordinatorId,
      assignmentRole: input.role,
      effectiveFrom: input.effectiveFrom,
      effectiveTo: input.effectiveTo ?? null,
      reason: input.reason,
      assignedBy: actor.userId,
    })
    .returning();
  await audit(db, actor, {
    action: "coordinator.assigned",
    targetType: "investor",
    targetId: input.investorId,
    investorId: input.investorId,
    reason: input.reason,
    changes: { before: previous.map((p) => ({ coordinatorId: p.coordinatorId, role: p.assignmentRole })), after: { coordinatorId: input.coordinatorId, role: input.role, from: input.effectiveFrom, to: input.effectiveTo } },
  });
  await emit(db, "coordinator.reassigned", a.id, {
    investorId: input.investorId,
    audience: ["investor"],
    userIds: [input.coordinatorId],
    title: input.role === "temporary" ? `Temporary coordinator: ${coord.name}` : `Your ${input.role} coordinator is ${coord.name}`,
    body: `${coord.name} is your ${input.role} coordinator from ${input.effectiveFrom}${input.effectiveTo ? ` until ${input.effectiveTo}` : ""}.`,
    links: { investor: "/portal/coordinator" },
    link: `/coordinator/investors/${input.investorId}`,
  });
  return a;
}

export async function endAssignment(db: Executor, actor: Actor, assignmentId: string, reason: string) {
  requirePermission(actor, "assignments.manage");
  const [a] = await db.select().from(coordinatorAssignments).where(eq(coordinatorAssignments.id, assignmentId));
  if (!a) throw notFound("Assignment");
  await assertInvestorAccess(db, actor, a.investorId);
  await db.update(coordinatorAssignments).set({ endedAt: new Date(), effectiveTo: a.effectiveTo && a.effectiveTo < today() ? a.effectiveTo : today() }).where(eq(coordinatorAssignments.id, assignmentId));
  await audit(db, actor, { action: "coordinator.assignment_ended", targetType: "investor", targetId: a.investorId, investorId: a.investorId, reason, changes: { coordinatorId: a.coordinatorId } });
}

export async function listNotes(db: Executor, investorId: string) {
  return db
    .select({ id: investorNotes.id, kind: investorNotes.kind, body: investorNotes.body, contactAt: investorNotes.contactAt, createdAt: investorNotes.createdAt, author: users.name })
    .from(investorNotes)
    .innerJoin(users, eq(users.id, investorNotes.authorId))
    .where(eq(investorNotes.investorId, investorId))
    .orderBy(desc(investorNotes.createdAt));
}

export async function addNote(db: Executor, actor: Actor, investorId: string, input: { kind: "internal_note" | "meeting_minutes" | "contact_log"; body: string; contactAt?: string | null }) {
  requirePermission(actor, "notes.internal");
  await assertInvestorAccess(db, actor, investorId);
  if (!input.body.trim()) throw invalid("Note text is required.");
  const [n] = await db
    .insert(investorNotes)
    .values({ investorId, authorId: actor.userId, kind: input.kind, body: input.body.trim().slice(0, 5000), contactAt: input.contactAt ? new Date(input.contactAt) : null })
    .returning();
  await audit(db, actor, { action: "investor.note_added", targetType: "investor", targetId: investorId, investorId, changes: { kind: input.kind } });
  return n;
}

export async function listCoordinators(db: Executor, actor: Actor) {
  requirePermission(actor, "coordinators.manage");
  const d = today();
  return db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      phone: users.phone,
      title: users.title,
      status: users.status,
      lastLoginAt: users.lastLoginAt,
      investors: sql<number>`(select count(distinct ca.investor_id)::int from coordinator_assignments ca where ca.coordinator_id = "users"."id"
        and ca.effective_from <= ${d} and (ca.effective_to is null or ca.effective_to > ${d}) and ca.ended_at is null)`,
      outstanding: sql<string>`(select coalesce(sum(l.credit - l.debit),0)::text from journal_lines l where l.account_code = '2000' and l.investor_id in
        (select ca.investor_id from coordinator_assignments ca where ca.coordinator_id = "users"."id" and ca.assignment_role = 'primary'
         and ca.effective_from <= ${d} and (ca.effective_to is null or ca.effective_to > ${d}) and ca.ended_at is null))`,
    })
    .from(users)
    .where(eq(users.role, "coordinator"))
    .orderBy(asc(users.name));
}

export async function activeCoordinatorOptions(db: Executor) {
  return db.select({ id: users.id, name: users.name }).from(users).where(and(eq(users.role, "coordinator"), eq(users.status, "active"))).orderBy(asc(users.name));
}

export async function listEntities(db: Executor) {
  return db.select().from(businessEntities).orderBy(asc(businessEntities.code));
}

/** Upcoming temporary coverage ending within a window (for admin reminders). */
export async function expiringCoverage(db: Executor, days = 14) {
  const d = today();
  return db
    .select({ id: coordinatorAssignments.id, investorId: coordinatorAssignments.investorId, effectiveTo: coordinatorAssignments.effectiveTo })
    .from(coordinatorAssignments)
    .where(and(eq(coordinatorAssignments.assignmentRole, "temporary"), isNull(coordinatorAssignments.endedAt), lte(coordinatorAssignments.effectiveTo, addDays(d, days)), gt(coordinatorAssignments.effectiveTo, d)));
}
