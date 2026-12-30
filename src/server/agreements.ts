/**
 * Funding agreements: versioned terms, lifecycle, schedules and rate history.
 * Amendments never rewrite posted history: they create a new approved version
 * effective from a date, and only instalments after that date are regenerated.
 */
import { z } from "zod";
import { and, asc, desc, eq, gt, ilike, inArray, lte, ne, or, sql } from "drizzle-orm";
import type { Executor, Tx } from "@/db/client";
import {
  agreementStatusHistory,
  agreementVersions,
  businessEntities,
  calculationRuns,
  disbursements,
  documents,
  fundingAgreements,
  investors,
  journalEntries,
  paymentAllocations,
  payments,
  rateHistory,
  repaymentSchedules,
  scheduleInstalments,
} from "@/db/schema";
import { type AgreementTerms, RULE_VERSION, generateSchedule, rateAt, validateTerms, type Schedule } from "@/domain/interest";
import { addDays, isBizDate, today, type BizDate } from "@/domain/dates";
import { D, dec, moneyStr, sum } from "@/domain/money";
import { audit } from "./audit";
import { createApprovalRequest } from "./approvals";
import { forbidden, invalid, invalidState, notFound } from "./errors";
import { nextCode } from "./ids";
import { agreementBalances } from "./ledger";
import { emit } from "./notifications";
import { sha256 } from "./crypto";
import { type Actor, assertAgreementAccess, assertInvestorAccess, can, entityAllowed, investorScope, membershipFor, requirePermission } from "./rbac";

export type AgreementStatus =
  | "draft"
  | "pending_approval"
  | "pending_acceptance"
  | "signed"
  | "funding_pending"
  | "active"
  | "partially_repaid"
  | "maturing"
  | "matured"
  | "overdue"
  | "fully_settled"
  | "closed"
  | "renewed"
  | "restructured"
  | "cancelled";

export const STATUS_LABELS: Record<AgreementStatus, string> = {
  draft: "Draft",
  pending_approval: "Pending approval",
  pending_acceptance: "Pending acceptance",
  signed: "Signed",
  funding_pending: "Funding pending",
  active: "Active",
  partially_repaid: "Partially repaid",
  maturing: "Maturing",
  matured: "Matured",
  overdue: "Overdue",
  fully_settled: "Fully settled",
  closed: "Closed",
  renewed: "Renewed",
  restructured: "Restructured",
  cancelled: "Cancelled",
};

const TRANSITIONS: Record<AgreementStatus, AgreementStatus[]> = {
  draft: ["pending_approval", "cancelled"],
  pending_approval: ["pending_acceptance", "draft", "cancelled"],
  pending_acceptance: ["signed", "cancelled"],
  signed: ["funding_pending", "cancelled"],
  funding_pending: ["active", "cancelled"],
  active: ["partially_repaid", "maturing", "matured", "overdue", "fully_settled", "restructured", "renewed"],
  partially_repaid: ["active", "maturing", "matured", "overdue", "fully_settled", "restructured", "renewed"],
  maturing: ["active", "partially_repaid", "matured", "overdue", "fully_settled", "renewed", "restructured"],
  matured: ["overdue", "fully_settled", "renewed", "restructured"],
  overdue: ["active", "partially_repaid", "maturing", "matured", "fully_settled", "restructured", "renewed"],
  fully_settled: ["closed", "renewed"],
  closed: [],
  renewed: ["active", "partially_repaid"],
  restructured: ["active", "partially_repaid"],
  cancelled: [],
};

export const LIVE_STATUSES: AgreementStatus[] = ["active", "partially_repaid", "maturing", "matured", "overdue", "renewed", "restructured"];

export function canTransition(from: AgreementStatus, to: AgreementStatus) {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export async function transition(db: Executor, agreementId: string, to: AgreementStatus, reason: string, actor: Actor | null) {
  const [a] = await db.select().from(fundingAgreements).where(eq(fundingAgreements.id, agreementId));
  if (!a) throw notFound("Agreement");
  if (a.status === to) return;
  if (!canTransition(a.status as AgreementStatus, to)) throw invalidState(`An agreement cannot move from ${STATUS_LABELS[a.status as AgreementStatus]} to ${STATUS_LABELS[to]}.`);
  // Status changes do not bump the content version, so pending requests on unchanged terms stay valid.
  await db.update(fundingAgreements).set({ status: to, updatedAt: new Date() }).where(eq(fundingAgreements.id, agreementId));
  await db.insert(agreementStatusHistory).values({ agreementId, fromStatus: a.status, toStatus: to, reason, actorId: actor?.userId ?? null });
}

export const agreementInputSchema = z.object({
  investorId: z.string().uuid(),
  entityId: z.string().uuid(),
  purpose: z.string().trim().max(500).optional().nullable(),
  terms: z.unknown(),
  submit: z.boolean().default(true),
});

export async function createAgreement(db: Executor, actor: Actor, raw: z.input<typeof agreementInputSchema>) {
  if (!can(actor, "agreements.create") && !can(actor, "agreements.draft")) throw forbidden();
  const input = agreementInputSchema.parse(raw);
  await assertInvestorAccess(db, actor, input.investorId);
  if (!entityAllowed(actor, input.entityId)) throw forbidden("You cannot create agreements for this entity.");
  const [inv] = await db.select().from(investors).where(eq(investors.id, input.investorId));
  if (!inv) throw notFound("Investor");
  if (!["active", "on_hold"].includes(inv.status) && actor.role === "admin") throw invalid("The investor must be active before agreements can be created.");
  const v = validateTerms(input.terms);
  if (!v.ok || !v.terms) throw invalid("The agreement terms are not valid.", v.errors);
  const terms = v.terms;
  const isAdmin = can(actor, "agreements.create");
  const code = await nextCode(db, "AGR");
  const [agr] = await db
    .insert(fundingAgreements)
    .values({
      code,
      investorId: input.investorId,
      entityId: input.entityId,
      currency: terms.currency,
      purpose: input.purpose ?? null,
      facilityAmount: moneyStr(terms.principal, terms.currency),
      status: "draft",
      startDate: terms.startDate,
      maturityDate: terms.maturityDate,
      createdBy: actor.userId,
    })
    .returning();
  const [ver] = await db
    .insert(agreementVersions)
    .values({ agreementId: agr.id, versionNo: 1, effectiveFrom: terms.startDate, terms, status: "draft", changeKind: "original", ruleVersion: RULE_VERSION, createdBy: actor.userId })
    .returning();
  await db.update(fundingAgreements).set({ currentVersionId: ver.id }).where(eq(fundingAgreements.id, agr.id));
  await db.insert(agreementStatusHistory).values({ agreementId: agr.id, toStatus: "draft", reason: "Created", actorId: actor.userId });
  await audit(db, actor, { action: "agreement.created", targetType: "agreement", targetId: agr.id, investorId: agr.investorId, changes: { after: { code, principal: terms.principal, currency: terms.currency } } });
  if (isAdmin && input.submit) await submitAgreement(db, actor, agr.id, "New agreement");
  return { ...agr, versionId: ver.id, warnings: v.warnings };
}

export async function updateDraftTerms(db: Executor, actor: Actor, agreementId: string, termsRaw: unknown, purpose?: string | null) {
  if (!can(actor, "agreements.create") && !can(actor, "agreements.draft")) throw forbidden();
  const a = await assertAgreementAccess(db, actor, agreementId);
  if (a.status !== "draft") throw invalidState("Only draft agreements can be edited. Use an amendment for approved agreements.");
  const v = validateTerms(termsRaw);
  if (!v.ok || !v.terms) throw invalid("The agreement terms are not valid.", v.errors);
  await db.update(agreementVersions).set({ terms: v.terms, effectiveFrom: v.terms.startDate }).where(eq(agreementVersions.id, a.currentVersionId!));
  await db
    .update(fundingAgreements)
    .set({ facilityAmount: moneyStr(v.terms.principal, v.terms.currency), currency: v.terms.currency, startDate: v.terms.startDate, maturityDate: v.terms.maturityDate, purpose: purpose ?? a.purpose, version: a.version + 1, updatedAt: new Date() })
    .where(eq(fundingAgreements.id, agreementId));
  await audit(db, actor, { action: "agreement.draft_updated", targetType: "agreement", targetId: agreementId, investorId: a.investorId });
}

export async function submitAgreement(db: Executor, actor: Actor, agreementId: string, reason: string) {
  requirePermission(actor, "agreements.create");
  const a = await assertAgreementAccess(db, actor, agreementId);
  if (a.status !== "draft") throw invalidState("Only drafts can be submitted for approval.");
  const [ver] = await db.select().from(agreementVersions).where(eq(agreementVersions.id, a.currentVersionId!));
  const terms = ver.terms as AgreementTerms;
  const schedule = generateSchedule(terms);
  await db.update(agreementVersions).set({ status: "pending_approval" }).where(eq(agreementVersions.id, ver.id));
  await transition(db, agreementId, "pending_approval", reason, actor);
  const [fresh] = await db.select().from(fundingAgreements).where(eq(fundingAgreements.id, agreementId));
  return createApprovalRequest(db, actor, {
    action: "agreement_create",
    targetType: "agreement",
    targetId: agreementId,
    targetVersion: fresh.version,
    entityId: a.entityId,
    investorId: a.investorId,
    agreementId,
    amount: terms.principal,
    currency: terms.currency,
    after: { code: a.code, versionId: ver.id, terms, projection: { totals: schedule.totals, nominalAnnualRate: schedule.nominalAnnualRate, effectiveAnnualRate: schedule.effectiveAnnualRate, emiAmount: schedule.emiAmount, instalments: schedule.instalments.length } },
    reason,
  });
}

/** Persist a projected schedule as the current schedule (optionally regenerating from a date). */
export async function persistSchedule(
  db: Executor,
  agreementId: string,
  versionId: string,
  terms: AgreementTerms,
  opts: { from?: BizDate; openingBalance?: string; actorId?: string | null } = {},
): Promise<{ scheduleId: string; schedule: Schedule }> {
  const schedule = generateSchedule(terms, opts.from ? { regenerateFrom: opts.from, openingBalance: opts.openingBalance } : {});
  const [run] = await db
    .insert(calculationRuns)
    .values({
      agreementId,
      kind: "schedule",
      ruleVersion: schedule.ruleVersion,
      asOf: opts.from ?? terms.startDate,
      inputs: { terms, regenerateFrom: opts.from ?? null, openingBalance: opts.openingBalance ?? null },
      outputs: { totals: schedule.totals, nominal: schedule.nominalAnnualRate, effective: schedule.effectiveAnnualRate, assumptions: schedule.assumptions },
      createdBy: opts.actorId ?? null,
    })
    .returning();
  if (opts.from) {
    await db
      .update(scheduleInstalments)
      .set({ status: "superseded" })
      .where(and(eq(scheduleInstalments.agreementId, agreementId), gt(scheduleInstalments.dueDate, opts.from), ne(scheduleInstalments.status, "superseded")));
    await db
      .update(scheduleInstalments)
      .set({ preserved: true })
      .where(and(eq(scheduleInstalments.agreementId, agreementId), lte(scheduleInstalments.dueDate, opts.from), ne(scheduleInstalments.status, "superseded")));
  } else {
    await db.update(scheduleInstalments).set({ status: "superseded" }).where(and(eq(scheduleInstalments.agreementId, agreementId), ne(scheduleInstalments.status, "superseded")));
  }
  await db.update(repaymentSchedules).set({ isCurrent: false }).where(eq(repaymentSchedules.agreementId, agreementId));
  const [sch] = await db
    .insert(repaymentSchedules)
    .values({ agreementId, agreementVersionId: versionId, calculationRunId: run.id, isCurrent: true, generatedFrom: opts.from ?? terms.startDate, summary: { totals: schedule.totals, nominal: schedule.nominalAnnualRate, effective: schedule.effectiveAnnualRate, emi: schedule.emiAmount ?? null, assumptions: schedule.assumptions } })
    .returning();
  const seqOffset = opts.from
    ? ((await db.select({ n: sql<number>`count(*)::int` }).from(scheduleInstalments).where(and(eq(scheduleInstalments.agreementId, agreementId), ne(scheduleInstalments.status, "superseded"))))[0]?.n ?? 0)
    : 0;
  if (schedule.instalments.length) {
    await db.insert(scheduleInstalments).values(
      schedule.instalments.map((i) => ({
        scheduleId: sch.id,
        agreementId,
        seq: i.seq + seqOffset,
        periodStart: i.periodStart,
        periodEnd: i.periodEnd,
        dueDate: i.dueDate,
        openingPrincipal: i.openingPrincipal,
        principalDue: i.principalDue,
        interestDue: i.interestDue,
        feesDue: i.feesDue,
        totalDue: i.totalDue,
        closingPrincipal: i.closingPrincipal,
        rate: i.rate,
        breakdown: { parts: i.parts, flags: i.flags, interestAccrued: i.interestAccrued, interestCapitalised: i.interestCapitalised },
      })),
    );
  }
  return { scheduleId: sch.id, schedule };
}

export async function recordRateHistory(db: Executor, agreementId: string, versionId: string, terms: AgreementTerms, from: BizDate, reason: string) {
  const regime = terms.interest.regime;
  const points = new Set<BizDate>([from]);
  if (regime.kind === "floating") regime.resets.forEach((r) => r.effectiveFrom >= from && points.add(r.effectiveFrom));
  if (regime.kind === "step") regime.steps.forEach((s) => s.from >= from && points.add(s.from));
  if (regime.kind === "custom") regime.rows.forEach((r) => r.from >= from && points.add(r.from));
  for (const d of [...points].sort()) {
    const r = rateAt(regime, d, dec(terms.principal));
    const reset = regime.kind === "floating" ? [...regime.resets].filter((x) => x.effectiveFrom <= d).sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1))[0] : undefined;
    await db.insert(rateHistory).values({
      agreementId,
      agreementVersionId: versionId,
      effectiveFrom: d,
      annualRate: r.toFixed(10),
      benchmark: regime.kind === "floating" ? regime.benchmark : null,
      benchmarkRate: reset?.benchmarkRate ?? null,
      spread: regime.kind === "floating" ? regime.spread : null,
      source: reset?.source ?? (regime.kind === "floating" ? "benchmark reset" : "contract"),
      reason,
    });
  }
}

/** Approval handler: agreement approved → pending acceptance with persisted projected schedule. */
export async function applyAgreementApproval(tx: Tx, agreementId: string, versionId: string, checker: Actor) {
  const [ver] = await tx.select().from(agreementVersions).where(eq(agreementVersions.id, versionId));
  if (!ver) throw notFound("Agreement version");
  const terms = ver.terms as AgreementTerms;
  await tx.update(agreementVersions).set({ status: "approved", approvedBy: checker.userId, approvedAt: new Date() }).where(eq(agreementVersions.id, versionId));
  await persistSchedule(tx, agreementId, versionId, terms, { actorId: checker.userId });
  await recordRateHistory(tx, agreementId, versionId, terms, terms.startDate, "Original terms");
  await transition(tx, agreementId, "pending_acceptance", "Approved by checker", checker);
  const [a] = await tx.select().from(fundingAgreements).where(eq(fundingAgreements.id, agreementId));
  await emit(tx, "agreement.approved", agreementId, {
    investorId: a.investorId,
    agreementId,
    audience: ["investor", "coordinators"],
    title: `Agreement ${a.code} ready for acceptance`,
    body: `Agreement ${a.code} has been approved. Please review and accept the terms.`,
    links: { investor: `/portal/agreements/${agreementId}`, coordinators: `/coordinator/agreements/${agreementId}` },
  });
}

/** Investor acceptance (click-through) with evidence: terms checksum, time, IP and user agent. */
export async function acceptAgreement(db: Executor, actor: Actor, agreementId: string, confirmText: string) {
  requirePermission(actor, "agreements.accept");
  const a = await assertAgreementAccess(db, actor, agreementId);
  const m = membershipFor(actor, a.investorId);
  if (!m || !["owner", "signatory"].includes(m.role)) throw forbidden("Only an owner or authorised signatory can accept agreements.");
  if (a.status !== "pending_acceptance") throw invalidState("This agreement is not awaiting acceptance.");
  if (confirmText.trim().toUpperCase() !== "I ACCEPT") throw invalid('Type "I ACCEPT" to confirm.');
  const [ver] = await db.select().from(agreementVersions).where(eq(agreementVersions.id, a.currentVersionId!));
  const checksum = sha256(JSON.stringify(ver.terms));
  await db.insert(documents).values({
    investorId: a.investorId,
    agreementId,
    category: "acceptance_evidence",
    title: `Acceptance of ${a.code} v${ver.versionNo}`,
    visibility: "investor",
    status: "active",
    signedChecksum: checksum,
    acceptanceEvidence: { userId: actor.userId, name: actor.name, at: new Date().toISOString(), ip: actor.ip ?? null, userAgent: actor.userAgent ?? null, versionNo: ver.versionNo, termsSha256: checksum },
    createdBy: actor.userId,
  });
  await transition(db, agreementId, "signed", "Accepted by investor", actor);
  await transition(db, agreementId, "funding_pending", "Awaiting capital receipt", actor);
  await audit(db, actor, { action: "agreement.accepted", targetType: "agreement", targetId: agreementId, investorId: a.investorId, changes: { termsSha256: checksum } });
  await emit(db, "agreement.signed", agreementId, {
    investorId: a.investorId,
    audience: ["coordinators", "admins"],
    title: `Agreement ${a.code} accepted`,
    body: `${actor.name} accepted ${a.code}. Funding is pending.`,
    link: `/admin/agreements/${agreementId}`,
  });
}

/** Admin records offline signature (signed document uploaded separately). */
export async function markSigned(db: Executor, actor: Actor, agreementId: string, reason: string) {
  requirePermission(actor, "agreements.create");
  const a = await assertAgreementAccess(db, actor, agreementId);
  if (a.status !== "pending_acceptance") throw invalidState("This agreement is not awaiting acceptance.");
  await transition(db, agreementId, "signed", reason, actor);
  await transition(db, agreementId, "funding_pending", "Awaiting capital receipt", actor);
  await audit(db, actor, { action: "agreement.marked_signed", targetType: "agreement", targetId: agreementId, investorId: a.investorId, reason });
}

export async function cancelAgreement(db: Executor, actor: Actor, agreementId: string, reason: string) {
  requirePermission(actor, "agreements.create");
  const a = await assertAgreementAccess(db, actor, agreementId);
  const posted = await db.select({ n: sql<number>`count(*)::int` }).from(journalEntries).where(eq(journalEntries.agreementId, agreementId));
  if (posted[0].n > 0) throw invalidState("Agreements with posted transactions cannot be cancelled; settle and close instead.");
  await transition(db, agreementId, "cancelled", reason, actor);
  await audit(db, actor, { action: "agreement.cancelled", targetType: "agreement", targetId: agreementId, investorId: a.investorId, reason });
}

export const amendmentSchema = z.object({
  changeKind: z.enum(["amendment", "rate_revision", "extension", "renewal", "restructure"]),
  effectiveFrom: z.string().refine(isBizDate, "Invalid date"),
  terms: z.unknown(),
  reason: z.string().trim().min(5, "Explain the amendment"),
  proofDocumentIds: z.array(z.string().uuid()).optional(),
});

export async function requestAmendment(db: Executor, actor: Actor, agreementId: string, raw: z.input<typeof amendmentSchema>) {
  requirePermission(actor, "agreements.amend");
  const input = amendmentSchema.parse(raw);
  const a = await assertAgreementAccess(db, actor, agreementId);
  if (["draft", "pending_approval", "cancelled", "closed"].includes(a.status)) throw invalidState("This agreement cannot be amended in its current state.");
  const v = validateTerms(input.terms);
  if (!v.ok || !v.terms) throw invalid("The amended terms are not valid.", v.errors);
  const [cur] = await db.select().from(agreementVersions).where(eq(agreementVersions.id, a.currentVersionId!));
  const curTerms = cur.terms as AgreementTerms;
  if (v.terms.currency !== curTerms.currency) throw invalid("Currency cannot change by amendment.");
  if (v.terms.startDate !== curTerms.startDate) throw invalid("The original start date cannot change; use the effective date for the amendment.");
  if (input.effectiveFrom < curTerms.startDate || input.effectiveFrom >= v.terms.maturityDate) throw invalid("Effective date must fall within the agreement term.");
  const pending = await db.select().from(agreementVersions).where(and(eq(agreementVersions.agreementId, agreementId), eq(agreementVersions.status, "pending_approval")));
  if (pending.length) throw invalidState("An amendment is already awaiting approval.");
  const [latest] = await db.select({ n: sql<number>`max(version_no)::int` }).from(agreementVersions).where(eq(agreementVersions.agreementId, agreementId));
  const [ver] = await db
    .insert(agreementVersions)
    .values({
      agreementId,
      versionNo: (latest?.n ?? 1) + 1,
      effectiveFrom: input.effectiveFrom,
      terms: v.terms,
      status: "pending_approval",
      changeKind: input.changeKind,
      changeReason: input.reason,
      ruleVersion: RULE_VERSION,
      createdBy: actor.userId,
    })
    .returning();
  const preview = generateSchedule(v.terms);
  return createApprovalRequest(db, actor, {
    action: "agreement_amend",
    targetType: "agreement",
    targetId: agreementId,
    targetVersion: a.version,
    entityId: a.entityId,
    investorId: a.investorId,
    agreementId,
    amount: v.terms.principal,
    currency: v.terms.currency,
    before: { versionNo: cur.versionNo, terms: curTerms },
    after: { versionId: ver.id, versionNo: ver.versionNo, changeKind: input.changeKind, effectiveFrom: input.effectiveFrom, terms: v.terms, projectedTotals: preview.totals },
    reason: input.reason,
    proofDocumentIds: input.proofDocumentIds,
    backdated: input.effectiveFrom < today(),
  });
}

export async function applyAmendment(tx: Tx, agreementId: string, versionId: string, effectiveFrom: BizDate, changeKind: string, checker: Actor) {
  const [a] = await tx.select().from(fundingAgreements).where(eq(fundingAgreements.id, agreementId));
  const [ver] = await tx.select().from(agreementVersions).where(eq(agreementVersions.id, versionId));
  if (!a || !ver) throw notFound("Agreement version");
  const terms = ver.terms as AgreementTerms;
  await tx.update(agreementVersions).set({ status: "superseded" }).where(and(eq(agreementVersions.agreementId, agreementId), eq(agreementVersions.status, "approved")));
  await tx.update(agreementVersions).set({ status: "approved", approvedBy: checker.userId, approvedAt: new Date() }).where(eq(agreementVersions.id, versionId));
  await tx
    .update(fundingAgreements)
    .set({ currentVersionId: versionId, maturityDate: terms.maturityDate, facilityAmount: moneyStr(terms.principal, terms.currency), version: a.version + 1, updatedAt: new Date() })
    .where(eq(fundingAgreements.id, agreementId));
  const bal = await agreementBalances(tx, agreementId, addDays(effectiveFrom, -1));
  const funded = dec(bal.principal).gt(0);
  await persistSchedule(tx, agreementId, versionId, terms, funded ? { from: effectiveFrom, openingBalance: bal.principal, actorId: checker.userId } : { actorId: checker.userId });
  await recordRateHistory(tx, agreementId, versionId, terms, effectiveFrom, `${changeKind} v${ver.versionNo}`);
  if (changeKind === "renewal" || changeKind === "restructure") {
    const mid: AgreementStatus = changeKind === "renewal" ? "renewed" : "restructured";
    if (canTransition(a.status as AgreementStatus, mid)) {
      await transition(tx, agreementId, mid, `${changeKind} approved`, checker);
      await transition(tx, agreementId, "active", "Continuing on amended terms", checker);
    }
  }
  await emit(tx, changeKind === "renewal" ? "agreement.renewed" : "rate.changed", `${agreementId}:v${ver.versionNo}`, {
    investorId: a.investorId,
    agreementId,
    audience: ["investor", "coordinators"],
    title: `${a.code}: terms updated (v${ver.versionNo})`,
    body: `Version ${ver.versionNo} (${changeKind.replace("_", " ")}) applies from ${effectiveFrom}.`,
    links: { investor: `/portal/agreements/${agreementId}`, coordinators: `/coordinator/agreements/${agreementId}` },
  });
}

// ─── Queries ───

export interface ListAgreementsFilter {
  q?: string;
  status?: string;
  entityId?: string;
  currency?: string;
  investorId?: string;
  coordinatorId?: string;
  maturingWithinDays?: number;
  page?: number;
  pageSize?: number;
  sort?: "code" | "maturity" | "start" | "amount" | "status";
  dir?: "asc" | "desc";
}

export async function listAgreements(db: Executor, actor: Actor, f: ListAgreementsFilter = {}) {
  requirePermission(actor, "agreements.view");
  const scope = await investorScope(db, actor);
  const conds = [];
  if (scope !== "all") conds.push(scope.length ? inArray(fundingAgreements.investorId, scope) : sql`false`);
  if (actor.role === "admin" && !actor.allEntities) conds.push(actor.entityIds.length ? inArray(fundingAgreements.entityId, actor.entityIds) : sql`false`);
  if (actor.role === "user") conds.push(sql`"funding_agreements"."status" not in ('draft','pending_approval','cancelled')`);
  if (f.q) conds.push(or(ilike(fundingAgreements.code, `%${f.q}%`), ilike(investors.legalName, `%${f.q}%`), ilike(fundingAgreements.purpose, `%${f.q}%`)));
  if (f.status === "live") conds.push(inArray(fundingAgreements.status, LIVE_STATUSES));
  else if (f.status) conds.push(eq(fundingAgreements.status, f.status));
  if (f.entityId) conds.push(eq(fundingAgreements.entityId, f.entityId));
  if (f.currency) conds.push(eq(fundingAgreements.currency, f.currency));
  if (f.investorId) conds.push(eq(fundingAgreements.investorId, f.investorId));
  if (f.maturingWithinDays) conds.push(and(lte(fundingAgreements.maturityDate, addDays(today(), f.maturingWithinDays)), inArray(fundingAgreements.status, LIVE_STATUSES)));
  if (f.coordinatorId) {
    const d = today();
    conds.push(sql`exists (select 1 from coordinator_assignments ca where ca.investor_id = "funding_agreements"."investor_id" and ca.coordinator_id = ${f.coordinatorId}
      and ca.effective_from <= ${d} and (ca.effective_to is null or ca.effective_to > ${d}) and ca.ended_at is null)`);
  }
  const where = conds.length ? and(...conds) : undefined;
  const pageSize = Math.min(f.pageSize ?? 25, 500);
  const page = Math.max(f.page ?? 1, 1);
  const sortCol = { code: fundingAgreements.code, maturity: fundingAgreements.maturityDate, start: fundingAgreements.startDate, amount: fundingAgreements.facilityAmount, status: fundingAgreements.status }[f.sort ?? "code"];
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(fundingAgreements).innerJoin(investors, eq(investors.id, fundingAgreements.investorId)).where(where);
  const list = await db
    .select({
      id: fundingAgreements.id,
      code: fundingAgreements.code,
      investorId: fundingAgreements.investorId,
      investorName: investors.legalName,
      investorCode: investors.code,
      entityCode: businessEntities.code,
      entityName: businessEntities.name,
      currency: fundingAgreements.currency,
      facilityAmount: fundingAgreements.facilityAmount,
      status: fundingAgreements.status,
      startDate: fundingAgreements.startDate,
      maturityDate: fundingAgreements.maturityDate,
      purpose: fundingAgreements.purpose,
      outstanding: sql<string>`(select coalesce(sum(l.credit - l.debit),0)::text from journal_lines l where l.agreement_id = "funding_agreements"."id" and l.account_code = '2000')`,
      interestPayable: sql<string>`(select coalesce(sum(l.credit - l.debit),0)::text from journal_lines l where l.agreement_id = "funding_agreements"."id" and l.account_code = '2100')`,
      rate: sql<string | null>`(select rh.annual_rate::text from rate_history rh where rh.agreement_id = "funding_agreements"."id" and rh.effective_from <= ${today()} order by rh.effective_from desc, rh.created_at desc limit 1)`,
      ratePeriod: sql<string | null>`(select v.terms->'interest'->'regime'->>'period' from agreement_versions v where v.id = "funding_agreements"."current_version_id")`,
      nextDue: sql<string | null>`(select si.due_date::text from schedule_instalments si where si.agreement_id = "funding_agreements"."id" and si.status in ('upcoming','due','partially_paid','overdue') order by si.due_date limit 1)`,
    })
    .from(fundingAgreements)
    .innerJoin(investors, eq(investors.id, fundingAgreements.investorId))
    .innerJoin(businessEntities, eq(businessEntities.id, fundingAgreements.entityId))
    .where(where)
    .orderBy(f.dir === "desc" ? desc(sortCol) : asc(sortCol))
    .limit(pageSize)
    .offset((page - 1) * pageSize);
  return { rows: list, total: n, page, pageSize };
}

export async function currentInstalments(db: Executor, agreementId: string) {
  return db
    .select()
    .from(scheduleInstalments)
    .where(and(eq(scheduleInstalments.agreementId, agreementId), ne(scheduleInstalments.status, "superseded")))
    .orderBy(asc(scheduleInstalments.dueDate), asc(scheduleInstalments.seq));
}

export async function getAgreement(db: Executor, actor: Actor, agreementId: string) {
  requirePermission(actor, "agreements.view");
  const a = await assertAgreementAccess(db, actor, agreementId);
  const [inv] = await db.select({ id: investors.id, code: investors.code, legalName: investors.legalName, kind: investors.kind }).from(investors).where(eq(investors.id, a.investorId));
  const [entity] = await db.select().from(businessEntities).where(eq(businessEntities.id, a.entityId));
  const versions = await db.select().from(agreementVersions).where(eq(agreementVersions.agreementId, agreementId)).orderBy(desc(agreementVersions.versionNo));
  const visibleVersions = actor.role === "user" ? versions.filter((v) => v.status === "approved" || v.status === "superseded") : versions;
  const current = versions.find((v) => v.id === a.currentVersionId)!;
  const instalments = await currentInstalments(db, agreementId);
  const rates = await db.select().from(rateHistory).where(eq(rateHistory.agreementId, agreementId)).orderBy(asc(rateHistory.effectiveFrom), asc(rateHistory.createdAt));
  const balances = await agreementBalances(db, agreementId);
  const txns = await db.select().from(journalEntries).where(eq(journalEntries.agreementId, agreementId)).orderBy(desc(journalEntries.effectiveDate), desc(journalEntries.entryNo)).limit(500);
  const disb = await db.select().from(disbursements).where(eq(disbursements.agreementId, agreementId)).orderBy(asc(disbursements.valueDate));
  const pays = await db.select().from(payments).where(eq(payments.agreementId, agreementId)).orderBy(desc(payments.paymentDate));
  const history = await db.select().from(agreementStatusHistory).where(eq(agreementStatusHistory.agreementId, agreementId)).orderBy(asc(agreementStatusHistory.createdAt));
  const [sched] = await db.select().from(repaymentSchedules).where(and(eq(repaymentSchedules.agreementId, agreementId), eq(repaymentSchedules.isCurrent, true)));
  const docs = await db
    .select()
    .from(documents)
    .where(and(eq(documents.agreementId, agreementId), actor.role === "user" ? eq(documents.visibility, "investor") : sql`true`))
    .orderBy(desc(documents.createdAt));
  return {
    agreement: a,
    investor: inv,
    entity,
    versions: visibleVersions,
    current,
    terms: current.terms as AgreementTerms,
    instalments,
    rates,
    balances,
    transactions: txns,
    disbursements: disb,
    payments: actor.role === "user" ? pays.filter((p) => p.status === "posted" || p.status === "reversed") : pays,
    history,
    schedule: sched,
    documents: docs,
  };
}

/** Refresh instalment paid amounts and status from posted allocations. */
export async function refreshInstalments(db: Executor, agreementId: string, asOf = today(), graceDays?: number) {
  if (graceDays === undefined) {
    // The agreement's payment window: an instalment is overdue only after due date + graceDays.
    const [row] = await db
      .select({ terms: agreementVersions.terms })
      .from(fundingAgreements)
      .innerJoin(agreementVersions, eq(agreementVersions.id, fundingAgreements.currentVersionId))
      .where(eq(fundingAgreements.id, agreementId));
    graceDays = (row?.terms as AgreementTerms | undefined)?.repayment?.graceDays ?? 0;
  }
  const inst = await currentInstalments(db, agreementId);
  const allocs = await db
    .select({ instalmentId: paymentAllocations.instalmentId, component: paymentAllocations.component, amount: paymentAllocations.amount })
    .from(paymentAllocations)
    .innerJoin(payments, eq(payments.id, paymentAllocations.paymentId))
    .where(and(eq(payments.agreementId, agreementId), eq(payments.status, "posted")));
  for (const i of inst) {
    const mine = allocs.filter((x) => x.instalmentId === i.id);
    const p = sum(mine.filter((x) => x.component === "principal").map((x) => x.amount));
    const it = sum(mine.filter((x) => x.component === "interest").map((x) => x.amount));
    const f = sum(mine.filter((x) => x.component === "fees").map((x) => x.amount));
    const paid = p.plus(it).plus(f).plus(i.waived);
    let status = "upcoming";
    if (paid.gte(i.totalDue) && dec(i.totalDue).gt(0)) status = "paid";
    else if (dec(i.totalDue).isZero() && i.dueDate <= asOf) status = "paid";
    else if (addDays(i.dueDate, graceDays) < asOf) status = "overdue";
    else if (paid.gt(0)) status = "partially_paid";
    else if (i.dueDate <= asOf) status = "due";
    if (status === "overdue" && paid.gt(0)) status = "overdue";
    await db
      .update(scheduleInstalments)
      .set({ principalPaid: p.toFixed(2), interestPaid: it.toFixed(2), feesPaid: f.toFixed(2), status })
      .where(eq(scheduleInstalments.id, i.id));
  }
}

/** Derive lifecycle status from ledger balances and instalment state. */
export async function refreshAgreementStatus(db: Executor, agreementId: string, asOf = today(), actor: Actor | null = null) {
  const [a] = await db.select().from(fundingAgreements).where(eq(fundingAgreements.id, agreementId));
  if (!a || !LIVE_STATUSES.includes(a.status as AgreementStatus)) return;
  const bal = await agreementBalances(db, agreementId);
  const inst = await currentInstalments(db, agreementId);
  const repaid = (await db.select({ n: sql<number>`count(*)::int` }).from(payments).where(and(eq(payments.agreementId, agreementId), eq(payments.status, "posted"))))[0].n > 0;
  let target: AgreementStatus = repaid ? "partially_repaid" : "active";
  if (inst.some((i) => i.status === "overdue")) target = "overdue";
  else if (a.maturityDate && a.maturityDate <= asOf) target = "matured";
  else if (a.maturityDate && a.maturityDate <= addDays(asOf, 30)) target = "maturing";
  if (dec(bal.totalPayable).lte(0) && dec(bal.principal).lte(0) && repaid) target = a.status === "fully_settled" ? "fully_settled" : (a.status as AgreementStatus);
  if (target !== a.status && canTransition(a.status as AgreementStatus, target)) await transition(db, agreementId, target, "Derived from balances and schedule", actor);
}

const PERIOD_WORD: Record<string, string> = { monthly: "per month", quarterly: "per quarter", half_yearly: "per half-year", weekly: "per week", daily: "per day" };
/** The rate as the contract quotes it, e.g. "3.99% per month" or "12.00% p.a.". */
export function quotedRateLabel(t: AgreementTerms): string {
  const g = t.interest.regime;
  if (g.kind === "zero") return "0%";
  if (g.kind === "fixed" && g.period && PERIOD_WORD[g.period]) return `${dec(g.rate).times(100).toFixed(2)}% ${PERIOD_WORD[g.period]}`;
  return `${rateAt(g, t.startDate, dec(t.principal)).times(100).toFixed(2)}% p.a.`;
}

export function termsSummary(t: AgreementTerms): string {
  return `${quotedRateLabel(t)} · ${t.interest.basis.replace("_", " ")} · ${t.repayment.pattern.replace("_", " ")} ${t.repayment.frequency.replace("_", "-")}`;
}

export { D };
