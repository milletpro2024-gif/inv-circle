/**
 * Capital receipts, repayments and other maker-checker financial actions.
 * Flow: record (maker) → verify & approve (checker) → allocate → post atomically
 * (journal + allocations + instalment refresh + receipt notification).
 */
import { z } from "zod";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Executor, Tx } from "@/db/client";
import { agreementVersions, disbursements, fundingAgreements, investors, journalEntries, paymentAllocations, payments, scheduleInstalments, users } from "@/db/schema";
import { allocatePayment, type AllocationResult } from "@/domain/allocation";
import type { AgreementTerms } from "@/domain/interest";
import { addDays, isBizDate, today, type BizDate } from "@/domain/dates";
import { D, dec, moneyStr, sum } from "@/domain/money";
import { audit } from "./audit";
import { createApprovalRequest, type ApprovalRequest } from "./approvals";
import { conflict, forbidden, invalid, invalidState, notFound } from "./errors";
import { nextCode } from "./ids";
import { ACCOUNTS, type AccountCode, agreementBalances, postJournal, reverseJournal } from "./ledger";
import { emit } from "./notifications";
import { accrueAgreement, trueUpAccruals, unpostedAccrual } from "./accruals";
import { LIVE_STATUSES, currentInstalments, refreshAgreementStatus, refreshInstalments, transition } from "./agreements";
import { type Actor, assertAgreementAccess, can, investorScope, requirePermission } from "./rbac";

const money = z.string().trim().regex(/^\d+(\.\d{1,2})?$/, "Enter an amount with up to 2 decimals");
const bizDate = z.string().refine(isBizDate, "Invalid date");

async function termsOf(db: Executor, agreementId: string): Promise<AgreementTerms> {
  const [a] = await db.select().from(fundingAgreements).where(eq(fundingAgreements.id, agreementId));
  const [v] = await db.select().from(agreementVersions).where(eq(agreementVersions.id, a.currentVersionId!));
  return v.terms as AgreementTerms;
}

// ─────────────── Capital receipts (disbursements from investor) ───────────────

export const disbursementSchema = z.object({
  agreementId: z.string().uuid(),
  trancheRef: z.string().trim().min(1).max(60),
  grossAmount: money,
  valueDate: bizDate,
  bankReference: z.string().trim().min(3, "Bank reference / UTR is required").max(60),
  additional: z.boolean().default(false),
  reason: z.string().trim().min(3).default("Capital receipt"),
  proofDocumentIds: z.array(z.string().uuid()).optional(),
});

export async function recordDisbursement(db: Executor, actor: Actor, raw: z.input<typeof disbursementSchema>) {
  requirePermission(actor, "disbursements.record");
  const input = disbursementSchema.parse(raw);
  const a = await assertAgreementAccess(db, actor, input.agreementId);
  if (!["funding_pending", ...LIVE_STATUSES].includes(a.status as never)) throw invalidState("Capital can be received only after the agreement is signed.");
  if (input.valueDate > today()) throw invalid("Value date cannot be in the future.");
  if (a.startDate && input.valueDate < a.startDate) throw invalid("Value date cannot be before the agreement start date.");
  const terms = await termsOf(db, a.id);
  const prior = await db.select().from(disbursements).where(and(eq(disbursements.agreementId, a.id), inArray(disbursements.status, ["pending_approval", "posted"])));
  const already = sum(prior.map((p) => p.grossAmount));
  if (already.plus(input.grossAmount).gt(a.facilityAmount) && !input.additional) {
    throw invalid(`This exceeds the approved facility (${moneyStr(a.facilityAmount, a.currency)}). Mark it as an additional disbursement if that is intended.`);
  }
  const dup = await db.select().from(disbursements).where(and(eq(disbursements.bankReference, input.bankReference), ne(disbursements.status, "rejected")));
  if (dup.length) throw conflict("This bank reference has already been recorded.");
  const discount = prior.length === 0 ? dec(terms.interest.upfrontDiscount ?? "0") : new D(0);
  const [d] = await db
    .insert(disbursements)
    .values({
      agreementId: a.id,
      trancheRef: input.trancheRef,
      grossAmount: input.grossAmount,
      discountAmount: discount.toFixed(2),
      netAmount: dec(input.grossAmount).minus(discount).toFixed(2),
      valueDate: input.valueDate,
      bankReference: input.bankReference,
      status: "pending_approval",
      createdBy: actor.userId,
    })
    .returning();
  const req = await createApprovalRequest(db, actor, {
    action: "disbursement_post",
    targetType: "disbursement",
    targetId: d.id,
    entityId: a.entityId,
    investorId: a.investorId,
    agreementId: a.id,
    amount: input.grossAmount,
    currency: a.currency,
    after: { agreement: a.code, trancheRef: d.trancheRef, grossAmount: d.grossAmount, discountAmount: d.discountAmount, netAmount: d.netAmount, valueDate: d.valueDate, bankReference: d.bankReference, additional: input.additional },
    reason: input.reason,
    proofDocumentIds: input.proofDocumentIds,
    backdated: input.valueDate < addDays(today(), -7),
  });
  await db.update(disbursements).set({ approvalRequestId: req.id }).where(eq(disbursements.id, d.id));
  return { disbursement: d, approval: req };
}

export async function applyDisbursement(tx: Tx, req: ApprovalRequest, checker: Actor) {
  const [d] = await tx.select().from(disbursements).where(eq(disbursements.id, req.targetId!)).for("update");
  if (!d || d.status !== "pending_approval") throw invalidState("This capital receipt is no longer pending.");
  const [a] = await tx.select().from(fundingAgreements).where(eq(fundingAgreements.id, d.agreementId));
  const je = await postJournal(tx, {
    postingKey: `disb:${d.id}`,
    entityId: a.entityId,
    agreementId: a.id,
    investorId: a.investorId,
    currency: a.currency,
    category: "capital_receipt",
    effectiveDate: d.valueDate,
    description: `Capital received — ${a.code} tranche ${d.trancheRef}`,
    reference: d.bankReference,
    approvalRequestId: req.id,
    initiatorId: req.makerId,
    checkerId: checker.userId,
    reconciliationStatus: "unreconciled",
    lines: [
      { account: ACCOUNTS.BANK, debit: d.netAmount, memo: "Cash received" },
      { account: ACCOUNTS.PREPAID_DISCOUNT, debit: d.discountAmount, memo: "Upfront discount retained" },
      { account: ACCOUNTS.PRINCIPAL, credit: d.grossAmount, memo: "Gross principal" },
    ],
  });
  await tx.update(disbursements).set({ status: "posted", journalEntryId: je.id }).where(eq(disbursements.id, d.id));
  if (a.status === "funding_pending") await transition(tx, a.id, "active", "First capital receipt posted", checker);
  if (a.lastAccrualDate && d.valueDate < a.lastAccrualDate) await trueUpAccruals(tx, a.id, `disb:${d.id}`);
  await emit(tx, "disbursement.posted", d.id, {
    investorId: a.investorId,
    agreementId: a.id,
    audience: ["investor", "coordinators"],
    title: `Capital receipt verified — ${a.code}`,
    body: `We have verified receipt of ${moneyStr(d.grossAmount, a.currency)} ${a.currency} (value date ${d.valueDate}) for ${a.code}.`,
    links: { investor: `/portal/agreements/${a.id}`, coordinators: `/coordinator/agreements/${a.id}` },
  });
}

// ─────────────── Repayments ───────────────

export const paymentSchema = z.object({
  agreementId: z.string().uuid(),
  paymentDate: bizDate,
  cashAmount: money,
  tdsAmount: money.default("0"),
  method: z.enum(["neft", "rtgs", "imps", "upi", "cheque", "other"]),
  utr: z.string().trim().min(4, "UTR / reference is required").max(60),
  proofDocumentId: z.string().uuid().optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
  excessTreatment: z.enum(["advance", "prepay_principal", "refund"]).default("advance"),
});

/** Dues for allocation as of a date: unpaid instalment components plus penalty payable. */
export async function duesFor(db: Executor, agreementId: string) {
  const inst = await currentInstalments(db, agreementId);
  const bal = await agreementBalances(db, agreementId);
  const unpaid = inst
    .map((i) => ({
      id: i.id,
      seq: i.seq,
      dueDate: i.dueDate,
      principal: dec(i.principalDue).minus(i.principalPaid).toFixed(2),
      interest: dec(i.interestDue).minus(i.interestPaid).minus(i.waived).toFixed(2),
      fees: dec(i.feesDue).minus(i.feesPaid).toFixed(2),
    }))
    .map((i) => ({ ...i, interest: dec(i.interest).lt(0) ? "0.00" : i.interest }))
    .filter((i) => dec(i.principal).gt(0) || dec(i.interest).gt(0) || dec(i.fees).gt(0));
  return { instalments: unpaid, balances: bal };
}

export async function previewAllocation(db: Executor, agreementId: string, gross: string, tds: string, asOf: BizDate, excess: "advance" | "prepay_principal" | "refund"): Promise<AllocationResult> {
  const terms = await termsOf(db, agreementId);
  const { instalments, balances } = await duesFor(db, agreementId);
  return allocatePayment({
    gross,
    tds,
    asOf,
    order: terms.repayment.allocationOrder,
    penaltyOutstanding: dec(balances.penaltyPayable).gt(0) ? balances.penaltyPayable : "0",
    instalments,
    principalOutstanding: balances.principal,
    excessTreatment: excess,
  });
}

export async function recordPayment(db: Executor, actor: Actor, raw: z.input<typeof paymentSchema>) {
  if (!can(actor, "payments.record") && !can(actor, "payments.submit")) throw forbidden();
  const input = paymentSchema.parse(raw);
  const a = await assertAgreementAccess(db, actor, input.agreementId);
  if (!LIVE_STATUSES.includes(a.status as never)) throw invalidState("Repayments can be recorded only on funded, live agreements.");
  if (input.paymentDate > today()) throw invalid("Payment date cannot be in the future.");
  if (a.startDate && input.paymentDate < a.startDate) throw invalid("Payment date cannot be before the agreement start.");
  if (dec(input.cashAmount).plus(input.tdsAmount).lte(0)) throw invalid("Payment amount must be greater than zero.");
  const dup = await db.select({ id: payments.id }).from(payments).where(and(eq(payments.entityId, a.entityId), eq(payments.utr, input.utr), sql`${payments.status} not in ('rejected','reversed')`));
  if (dup.length) throw conflict("A payment with this UTR/reference already exists for this entity.");
  const gross = dec(input.cashAmount).plus(input.tdsAmount).toFixed(2);
  const preview = await previewAllocation(db, a.id, gross, input.tdsAmount, input.paymentDate, input.excessTreatment);
  const code = await nextCode(db, "PAY");
  const backdated = input.paymentDate < addDays(today(), -7);
  const [p] = await db
    .insert(payments)
    .values({
      code,
      agreementId: a.id,
      investorId: a.investorId,
      entityId: a.entityId,
      currency: a.currency,
      paymentDate: input.paymentDate,
      cashAmount: dec(input.cashAmount).toFixed(2),
      tdsAmount: dec(input.tdsAmount).toFixed(2),
      grossAmount: gross,
      method: input.method,
      utr: input.utr,
      proofDocumentId: input.proofDocumentId ?? null,
      notes: input.notes ?? null,
      status: "pending_approval",
      isBackdated: backdated,
      submittedBy: actor.userId,
      excessTreatment: input.excessTreatment,
    })
    .returning();
  const req = await createApprovalRequest(db, actor, {
    action: "payment_post",
    targetType: "payment",
    targetId: p.id,
    targetVersion: p.version,
    entityId: a.entityId,
    investorId: a.investorId,
    agreementId: a.id,
    amount: gross,
    currency: a.currency,
    after: { code, agreement: a.code, paymentDate: p.paymentDate, cashAmount: p.cashAmount, tdsAmount: p.tdsAmount, grossAmount: gross, method: p.method, utr: p.utr, excessTreatment: p.excessTreatment, proposedAllocation: preview.totals, warnings: preview.warnings },
    reason: input.notes || `Repayment ${code} for ${a.code}`,
    proofDocumentIds: input.proofDocumentId ? [input.proofDocumentId] : [],
    backdated,
  });
  await db.update(payments).set({ approvalRequestId: req.id }).where(eq(payments.id, p.id));
  await audit(db, actor, { action: "payment.recorded", targetType: "payment", targetId: p.id, investorId: a.investorId, approvalRequestId: req.id, changes: { after: { code, gross, utr: p.utr } } });
  return { payment: p, approval: req, preview };
}

export async function applyPaymentPosting(tx: Tx, req: ApprovalRequest, checker: Actor) {
  const [p] = await tx.select().from(payments).where(eq(payments.id, req.targetId!)).for("update");
  if (!p || p.status !== "pending_approval") throw invalidState("This payment is no longer pending.");
  if (req.targetVersion !== null && p.version !== req.targetVersion) throw invalidState("The payment changed after submission; reject and resubmit.");
  const [a] = await tx.select().from(fundingAgreements).where(eq(fundingAgreements.id, p.agreementId));
  // Verification: duplicate reference across posted payments
  const dup = await tx.select({ id: payments.id }).from(payments).where(and(eq(payments.entityId, p.entityId), eq(payments.utr, p.utr!), eq(payments.status, "posted")));
  if (dup.length) throw invalidState("Another posted payment uses this UTR.");
  // Bring accruals up to the payment date so interest dues reflect the ledger.
  await accrueAgreement(tx, a.id, p.paymentDate);
  await refreshInstalments(tx, a.id, p.paymentDate);
  const alloc = await previewAllocation(tx, a.id, p.grossAmount, p.tdsAmount, p.paymentDate, p.excessTreatment as "advance");
  const t = alloc.totals;
  if (dec(p.tdsAmount).gt(dec(t.interest).plus(t.penalty))) throw invalid("Tax withheld cannot exceed the interest and penalty being paid.");
  const lines: { account: AccountCode; debit?: string; credit?: string; memo?: string }[] = [
    { account: ACCOUNTS.FEES_PAYABLE, debit: t.fees, memo: "Fees settled" },
    { account: ACCOUNTS.PENALTY_PAYABLE, debit: t.penalty, memo: "Default interest settled" },
    { account: ACCOUNTS.INTEREST_PAYABLE, debit: t.interest, memo: "Interest settled (gross)" },
    { account: ACCOUNTS.PRINCIPAL, debit: t.principal, memo: "Principal repaid" },
    { account: ACCOUNTS.OVERPAYMENTS, debit: t.overpayment, memo: "Overpayment recoverable" },
    { account: ACCOUNTS.BANK, credit: p.cashAmount, memo: "Cash paid" },
    { account: ACCOUNTS.TDS_PAYABLE, credit: p.tdsAmount, memo: "Tax withheld" },
  ];
  const je = await postJournal(tx, {
    postingKey: `pay:${p.id}`,
    entityId: a.entityId,
    agreementId: a.id,
    investorId: a.investorId,
    currency: a.currency,
    category: "repayment",
    effectiveDate: p.paymentDate,
    description: `Repayment ${p.code} — ${a.code}`,
    reference: p.utr,
    paymentMethod: p.method,
    proofDocumentId: p.proofDocumentId,
    approvalRequestId: req.id,
    initiatorId: p.submittedBy,
    checkerId: checker.userId,
    reconciliationStatus: "unreconciled",
    lines,
  });
  for (const l of alloc.lines) {
    await tx.insert(paymentAllocations).values({ paymentId: p.id, instalmentId: l.instalmentId, component: l.component, amount: l.amount });
  }
  if (dec(p.tdsAmount).gt(0)) await tx.insert(paymentAllocations).values({ paymentId: p.id, component: "tds", amount: p.tdsAmount });
  await tx.update(payments).set({ status: "posted", journalEntryId: je.id, postedAt: new Date(), version: p.version + 1 }).where(eq(payments.id, p.id));
  await refreshInstalments(tx, a.id);
  if (a.lastAccrualDate && p.paymentDate < addDays(a.lastAccrualDate, 0) && dec(t.principal).gt(0)) await trueUpAccruals(tx, a.id, `pay:${p.id}`);
  await refreshAgreementStatus(tx, a.id, today(), checker);
  await emit(tx, "payment.posted", p.id, {
    investorId: a.investorId,
    agreementId: a.id,
    audience: ["investor", "coordinators"],
    title: `Repayment verified — ${p.code}`,
    body: `${moneyStr(p.cashAmount, a.currency)} ${a.currency} paid on ${p.paymentDate} against ${a.code} (principal ${t.principal}, interest ${t.interest}${dec(p.tdsAmount).gt(0) ? `, tax withheld ${p.tdsAmount}` : ""}).`,
    links: { investor: `/portal/repayments`, coordinators: `/coordinator/agreements/${a.id}` },
  });
}

export async function rejectPayment(tx: Tx, req: ApprovalRequest) {
  await tx.update(payments).set({ status: "rejected" }).where(and(eq(payments.id, req.targetId!), eq(payments.status, "pending_approval")));
}

export async function listPayments(db: Executor, actor: Actor, f: { status?: string; agreementId?: string; investorId?: string; limit?: number } = {}) {
  const scope = await investorScope(db, actor);
  const conds = [];
  if (scope !== "all") conds.push(scope.length ? inArray(payments.investorId, scope) : sql`false`);
  if (actor.role === "admin" && !actor.allEntities) conds.push(actor.entityIds.length ? inArray(payments.entityId, actor.entityIds) : sql`false`);
  if (actor.role === "user") conds.push(inArray(payments.status, ["posted", "reversed"]));
  if (f.status) conds.push(eq(payments.status, f.status));
  if (f.agreementId) conds.push(eq(payments.agreementId, f.agreementId));
  if (f.investorId) conds.push(eq(payments.investorId, f.investorId));
  return db
    .select({ p: payments, agreementCode: fundingAgreements.code, investorName: investors.legalName, submittedByName: users.name })
    .from(payments)
    .innerJoin(fundingAgreements, eq(fundingAgreements.id, payments.agreementId))
    .innerJoin(investors, eq(investors.id, payments.investorId))
    .leftJoin(users, eq(users.id, payments.submittedBy))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(payments.paymentDate), desc(payments.createdAt))
    .limit(f.limit ?? 200);
}

export async function paymentAllocationsFor(db: Executor, paymentId: string) {
  return db
    .select({ a: paymentAllocations, seq: scheduleInstalments.seq, dueDate: scheduleInstalments.dueDate })
    .from(paymentAllocations)
    .leftJoin(scheduleInstalments, eq(scheduleInstalments.id, paymentAllocations.instalmentId))
    .where(eq(paymentAllocations.paymentId, paymentId))
    .orderBy(asc(scheduleInstalments.seq));
}

// ─────────────── Waivers, adjustments, reversals, capitalisation ───────────────

export const waiverSchema = z.object({
  agreementId: z.string().uuid(),
  component: z.enum(["interest", "penalty", "fees"]),
  amount: money,
  effectiveDate: bizDate,
  reason: z.string().trim().min(5),
});

export async function requestWaiver(db: Executor, actor: Actor, raw: z.input<typeof waiverSchema>) {
  requirePermission(actor, "ledger.adjust");
  const input = waiverSchema.parse(raw);
  const a = await assertAgreementAccess(db, actor, input.agreementId);
  const bal = await agreementBalances(db, a.id);
  const avail = input.component === "interest" ? bal.interestPayable : input.component === "penalty" ? bal.penaltyPayable : bal.feesPayable;
  if (dec(input.amount).gt(avail)) throw invalid(`Only ${avail} ${a.currency} is outstanding for ${input.component}.`);
  return createApprovalRequest(db, actor, {
    action: "waiver",
    targetType: "agreement",
    targetId: a.id,
    entityId: a.entityId,
    investorId: a.investorId,
    agreementId: a.id,
    amount: input.amount,
    currency: a.currency,
    before: { outstanding: avail },
    after: { component: input.component, amount: input.amount, effectiveDate: input.effectiveDate, outstandingAfter: dec(avail).minus(input.amount).toFixed(2) },
    reason: input.reason,
    backdated: input.effectiveDate < today(),
  });
}

export async function applyWaiver(tx: Tx, req: ApprovalRequest, checker: Actor) {
  const after = req.after as { component: "interest" | "penalty" | "fees"; amount: string; effectiveDate: string };
  const [a] = await tx.select().from(fundingAgreements).where(eq(fundingAgreements.id, req.agreementId!));
  const map = {
    interest: [ACCOUNTS.INTEREST_PAYABLE, ACCOUNTS.INTEREST_EXPENSE],
    penalty: [ACCOUNTS.PENALTY_PAYABLE, ACCOUNTS.PENALTY_EXPENSE],
    fees: [ACCOUNTS.FEES_PAYABLE, ACCOUNTS.FEES_EXPENSE],
  } as const;
  const [dr, cr] = map[after.component];
  await postJournal(tx, {
    postingKey: `waiver:${req.id}`,
    entityId: a.entityId,
    agreementId: a.id,
    investorId: a.investorId,
    currency: a.currency,
    category: "waiver",
    effectiveDate: after.effectiveDate,
    description: `Waiver of ${after.component}: ${req.reason}`,
    approvalRequestId: req.id,
    initiatorId: req.makerId,
    checkerId: checker.userId,
    lines: [
      { account: dr, debit: after.amount },
      { account: cr, credit: after.amount },
    ],
  });
  if (after.component === "interest") {
    // Attribute the waiver to the oldest instalments with unpaid interest.
    let left = dec(after.amount);
    const inst = await currentInstalments(tx, a.id);
    for (const i of inst) {
      if (left.lte(0)) break;
      const unpaid = dec(i.interestDue).minus(i.interestPaid).minus(i.waived);
      if (unpaid.lte(0)) continue;
      const take = unpaid.lt(left) ? unpaid : left;
      await tx.update(scheduleInstalments).set({ waived: dec(i.waived).plus(take).toFixed(2) }).where(eq(scheduleInstalments.id, i.id));
      left = left.minus(take);
    }
    await refreshInstalments(tx, a.id);
  }
}

export const adjustmentSchema = z.object({
  agreementId: z.string().uuid(),
  effectiveDate: bizDate,
  reason: z.string().trim().min(5),
  lines: z
    .array(z.object({ account: z.enum(Object.values(ACCOUNTS) as [AccountCode, ...AccountCode[]]), debit: money.default("0"), credit: money.default("0"), memo: z.string().max(200).optional() }))
    .min(2),
});

export async function requestAdjustment(db: Executor, actor: Actor, raw: z.input<typeof adjustmentSchema>) {
  requirePermission(actor, "ledger.adjust");
  const input = adjustmentSchema.parse(raw);
  const a = await assertAgreementAccess(db, actor, input.agreementId);
  const dr = sum(input.lines.map((l) => l.debit));
  const cr = sum(input.lines.map((l) => l.credit));
  if (!dr.eq(cr)) throw invalid(`Adjustment does not balance (debits ${dr.toFixed(2)}, credits ${cr.toFixed(2)}).`);
  return createApprovalRequest(db, actor, {
    action: "adjustment",
    targetType: "agreement",
    targetId: a.id,
    entityId: a.entityId,
    investorId: a.investorId,
    agreementId: a.id,
    amount: dr.toFixed(2),
    currency: a.currency,
    after: { effectiveDate: input.effectiveDate, lines: input.lines },
    reason: input.reason,
    backdated: input.effectiveDate < today(),
  });
}

export async function applyAdjustment(tx: Tx, req: ApprovalRequest, checker: Actor) {
  const after = req.after as { effectiveDate: string; lines: { account: AccountCode; debit: string; credit: string; memo?: string }[] };
  const [a] = await tx.select().from(fundingAgreements).where(eq(fundingAgreements.id, req.agreementId!));
  await postJournal(tx, {
    postingKey: `adj:${req.id}`,
    entityId: a.entityId,
    agreementId: a.id,
    investorId: a.investorId,
    currency: a.currency,
    category: "adjustment",
    effectiveDate: after.effectiveDate,
    description: `Adjustment: ${req.reason}`,
    approvalRequestId: req.id,
    initiatorId: req.makerId,
    checkerId: checker.userId,
    lines: after.lines,
  });
  await trueUpAccruals(tx, a.id, `adj:${req.id}`);
}

export async function requestReversal(db: Executor, actor: Actor, entryId: string, reason: string) {
  requirePermission(actor, "ledger.adjust");
  const [e] = await db.select().from(journalEntries).where(eq(journalEntries.id, entryId));
  if (!e) throw notFound("Journal entry");
  if (e.agreementId) await assertAgreementAccess(db, actor, e.agreementId);
  if (e.reversedById) throw invalidState("Already reversed.");
  if (e.reversalOfId) throw invalidState("Reversal entries cannot be reversed.");
  return createApprovalRequest(db, actor, {
    action: "reversal",
    targetType: "journal_entry",
    targetId: e.id,
    entityId: e.entityId,
    investorId: e.investorId,
    agreementId: e.agreementId,
    currency: e.currency,
    after: { entryNo: e.entryNo, category: e.category, effectiveDate: e.effectiveDate, description: e.description },
    reason,
  });
}

export async function applyReversal(tx: Tx, req: ApprovalRequest, checker: Actor) {
  const [e] = await tx.select().from(journalEntries).where(eq(journalEntries.id, req.targetId!));
  await reverseJournal(tx, e.id, { reason: req.reason, initiatorId: req.makerId, checkerId: checker.userId, approvalRequestId: req.id });
  const [p] = await tx.select().from(payments).where(eq(payments.journalEntryId, e.id));
  if (p) {
    await tx.update(payments).set({ status: "reversed", version: p.version + 1 }).where(eq(payments.id, p.id));
    await emit(tx, "payment.reversed", p.id, {
      investorId: p.investorId,
      audience: ["investor", "coordinators"],
      title: `Payment ${p.code} reversed`,
      body: `Payment ${p.code} was reversed: ${req.reason}`,
      links: { investor: "/portal/repayments" },
    });
  }
  const [d] = await tx.select().from(disbursements).where(eq(disbursements.journalEntryId, e.id));
  if (d) await tx.update(disbursements).set({ status: "reversed" }).where(eq(disbursements.id, d.id));
  if (e.agreementId) {
    await refreshInstalments(tx, e.agreementId);
    await trueUpAccruals(tx, e.agreementId, `rev:${e.id}`);
  }
}

export async function requestCapitalisation(db: Executor, actor: Actor, agreementId: string, amount: string, effectiveDate: string, reason: string) {
  requirePermission(actor, "ledger.adjust");
  const a = await assertAgreementAccess(db, actor, agreementId);
  const bal = await agreementBalances(db, a.id);
  if (dec(amount).lte(0) || dec(amount).gt(bal.interestPayable)) throw invalid(`Amount must be between 0 and the interest payable (${bal.interestPayable}).`);
  return createApprovalRequest(db, actor, {
    action: "capitalisation",
    targetType: "agreement",
    targetId: a.id,
    entityId: a.entityId,
    investorId: a.investorId,
    agreementId: a.id,
    amount,
    currency: a.currency,
    before: { principal: bal.principal, interestPayable: bal.interestPayable },
    after: { amount, effectiveDate, principalAfter: dec(bal.principal).plus(amount).toFixed(2) },
    reason,
  });
}

export async function applyCapitalisation(tx: Tx, req: ApprovalRequest, checker: Actor) {
  const after = req.after as { amount: string; effectiveDate: string };
  const [a] = await tx.select().from(fundingAgreements).where(eq(fundingAgreements.id, req.agreementId!));
  await postJournal(tx, {
    postingKey: `capreq:${req.id}`,
    entityId: a.entityId,
    agreementId: a.id,
    investorId: a.investorId,
    currency: a.currency,
    category: "capitalisation",
    effectiveDate: after.effectiveDate,
    description: `Approved capitalisation of interest: ${req.reason}`,
    approvalRequestId: req.id,
    initiatorId: req.makerId,
    checkerId: checker.userId,
    lines: [
      { account: ACCOUNTS.INTEREST_PAYABLE, debit: after.amount },
      { account: ACCOUNTS.PRINCIPAL, credit: after.amount },
    ],
  });
  await trueUpAccruals(tx, a.id, `capreq:${req.id}`);
}

// ─────────────── Settlement ───────────────

export async function previewSettlement(db: Executor, actor: Actor, agreementId: string, asOf: BizDate = today()) {
  const a = await assertAgreementAccess(db, actor, agreementId);
  const bal = await agreementBalances(db, a.id);
  const unposted = await unpostedAccrual(db, a.id, addDays(asOf, -1));
  const terms = await termsOf(db, a.id);
  const prepay = terms.prepayment;
  const total = dec(bal.principal).plus(bal.interestPayable).plus(unposted).plus(bal.penaltyPayable).plus(bal.feesPayable).minus(bal.advances).minus(bal.overpayments);
  return {
    agreement: a,
    asOf,
    principal: bal.principal,
    interestPayable: bal.interestPayable,
    interestAccruedUnposted: unposted,
    penalty: bal.penaltyPayable,
    fees: bal.feesPayable,
    advances: bal.advances,
    overpayments: bal.overpayments,
    totalDue: total.toFixed(2),
    prepaymentNote: prepay && !prepay.allowed && a.maturityDate && asOf < a.maturityDate ? "Contract does not permit prepayment before maturity; settlement requires approval as an exception." : null,
  };
}

export async function requestSettlement(db: Executor, actor: Actor, agreementId: string, reason: string) {
  requirePermission(actor, "payments.record");
  const pv = await previewSettlement(db, actor, agreementId);
  const a = pv.agreement;
  if (!LIVE_STATUSES.includes(a.status as never) && a.status !== "fully_settled") throw invalidState("Only live agreements can be settled.");
  if (dec(pv.totalDue).abs().gt(1)) throw invalidState(`Outstanding dues of ${pv.totalDue} ${a.currency} must be paid or waived before final settlement.`);
  return createApprovalRequest(db, actor, {
    action: "settlement",
    targetType: "agreement",
    targetId: a.id,
    targetVersion: a.version,
    entityId: a.entityId,
    investorId: a.investorId,
    agreementId: a.id,
    amount: pv.totalDue,
    currency: a.currency,
    before: { status: a.status },
    after: { ...pv, agreement: a.code },
    reason,
  });
}

export async function applySettlement(tx: Tx, req: ApprovalRequest, checker: Actor) {
  const [a] = await tx.select().from(fundingAgreements).where(eq(fundingAgreements.id, req.agreementId!));
  await accrueAgreement(tx, a.id, today());
  const bal = await agreementBalances(tx, a.id);
  const residual = dec(bal.interestPayable).plus(bal.penaltyPayable).plus(bal.feesPayable);
  if (dec(bal.principal).abs().gt(0)) throw invalidState("Principal is still outstanding; post the final repayment first.");
  if (residual.abs().gt(1)) throw invalidState("Outstanding interest or charges remain; settle or waive them first.");
  if (!residual.isZero()) {
    await postJournal(tx, {
      postingKey: `settle-round:${a.id}`,
      entityId: a.entityId,
      agreementId: a.id,
      investorId: a.investorId,
      currency: a.currency,
      category: "adjustment",
      effectiveDate: today(),
      description: "Final settlement rounding",
      approvalRequestId: req.id,
      checkerId: checker.userId,
      lines: residual.gt(0)
        ? [
            { account: ACCOUNTS.INTEREST_PAYABLE, debit: bal.interestPayable },
            { account: ACCOUNTS.PENALTY_PAYABLE, debit: bal.penaltyPayable },
            { account: ACCOUNTS.FEES_PAYABLE, debit: bal.feesPayable },
            { account: ACCOUNTS.ADJUSTMENTS, credit: residual },
          ]
        : [
            { account: ACCOUNTS.ADJUSTMENTS, debit: residual.abs() },
            { account: ACCOUNTS.INTEREST_PAYABLE, credit: residual.abs() },
          ],
    });
  }
  if (a.status !== "fully_settled") await transition(tx, a.id, "fully_settled", "Final settlement approved", checker);
  await transition(tx, a.id, "closed", "Closed after settlement", checker);
  await tx.update(scheduleInstalments).set({ status: "paid" }).where(and(eq(scheduleInstalments.agreementId, a.id), inArray(scheduleInstalments.status, ["upcoming", "due"]), sql`principal_due = 0 and interest_due = 0`));
  await emit(tx, "agreement.settled", a.id, {
    investorId: a.investorId,
    agreementId: a.id,
    audience: ["investor", "coordinators"],
    title: `${a.code} fully settled and closed`,
    body: `Agreement ${a.code} has been fully settled. Your final statement is available under Statements.`,
    links: { investor: `/portal/statements?agreementId=${a.id}` },
  });
}
