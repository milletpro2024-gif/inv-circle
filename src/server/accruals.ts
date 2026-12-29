/**
 * Posting of interest accruals, discount amortisation, contractual compounding,
 * fees and default interest. Idempotent by unique accrual/posting keys, and
 * reproducible: each posting equals round(cumulative precise accrual) minus
 * what was already posted, so re-runs and catch-up never double-post and
 * backdated events are trued-up with an adjustment.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Executor } from "@/db/client";
import { accruals, agreementVersions, calculationRuns, fundingAgreements, scheduleInstalments } from "@/db/schema";
import { accrueActual, amortiseDiscount, overdueCharge, RULE_VERSION, type AgreementTerms } from "@/domain/interest";
import { addDays, addMonths, maxDate, minDate, monthEnd, type BizDate, today } from "@/domain/dates";
import { D, type Dec, dec, roundMoney, sum } from "@/domain/money";
import { ACCOUNTS, agreementBalances, postJournal, principalEvents } from "./ledger";
import { LIVE_STATUSES, currentInstalments } from "./agreements";

interface VersionSlice {
  from: BizDate;
  to: BizDate;
  terms: AgreementTerms;
  versionNo: number;
}

/** Approved term versions in force over [from, to). */
export async function versionSlices(db: Executor, agreementId: string, from: BizDate, to: BizDate): Promise<VersionSlice[]> {
  const vs = await db
    .select()
    .from(agreementVersions)
    .where(and(eq(agreementVersions.agreementId, agreementId), inArray(agreementVersions.status, ["approved", "superseded"])))
    .orderBy(asc(agreementVersions.effectiveFrom), asc(agreementVersions.versionNo));
  // later versions with the same effective date replace earlier ones
  const byStart: { from: BizDate; terms: AgreementTerms; versionNo: number }[] = [];
  for (const v of vs) {
    const last = byStart[byStart.length - 1];
    if (last && last.from === v.effectiveFrom) byStart[byStart.length - 1] = { from: v.effectiveFrom, terms: v.terms as AgreementTerms, versionNo: v.versionNo };
    else byStart.push({ from: v.effectiveFrom, terms: v.terms as AgreementTerms, versionNo: v.versionNo });
  }
  const out: VersionSlice[] = [];
  for (let k = 0; k < byStart.length; k++) {
    const s = maxDate(byStart[k].from, from);
    const e = minDate(byStart[k + 1]?.from ?? "9999-12-31", to);
    if (s < e) out.push({ from: s, to: e, terms: byStart[k].terms, versionNo: byStart[k].versionNo });
  }
  return out;
}

/** Full-precision contractual interest accrued over [from, to) given posted principal events. */
export async function preciseAccrual(db: Executor, agreementId: string, from: BizDate, to: BizDate) {
  const events = await principalEvents(db, agreementId);
  const slices = await versionSlices(db, agreementId, from, to);
  let total = new D(0);
  const parts = [];
  for (const s of slices) {
    const r = accrueActual(s.terms, events, s.from, s.to);
    total = total.plus(r.amount);
    parts.push(...r.parts.map((p) => ({ ...p, versionNo: s.versionNo })));
  }
  return { total, parts };
}

function chunkBoundaries(terms: AgreementTerms, from: BizDate, to: BizDate): BizDate[] {
  const cuts = new Set<BizDate>([to]);
  // month ends bound catch-up batches
  for (let d = monthEnd(from); d < to; d = monthEnd(addDays(d, 1))) cuts.add(addDays(d, 1));
  if (terms.interest.basis === "compound") {
    const months = { daily: 0, monthly: 1, quarterly: 3, half_yearly: 6, annual: 12, none: 0 }[terms.interest.compounding];
    if (months) for (let k = 1; k < 1000; k++) {
      const c = addMonths(terms.startDate, months * k);
      if (c >= to) break;
      if (c > from) cuts.add(c);
    }
  }
  const mor = terms.repayment.moratorium;
  if (mor?.months && mor.interestTreatment === "capitalise") {
    const end = addMonths(terms.startDate, mor.months);
    if (end > from && end < to) cuts.add(end);
  }
  return [...cuts].sort();
}

function isCompoundingDate(terms: AgreementTerms, d: BizDate): boolean {
  if (terms.interest.basis !== "compound") return false;
  const months = { daily: 0, monthly: 1, quarterly: 3, half_yearly: 6, annual: 12, none: 0 }[terms.interest.compounding];
  if (!months) return false;
  for (let k = 1; k < 1000; k++) {
    const c = addMonths(terms.startDate, months * k);
    if (c === d) return true;
    if (c > d) return false;
  }
  return false;
}

async function postedInterestTotal(db: Executor, agreementId: string, kind: string): Promise<Dec> {
  const r = await db.select({ s: sql<string>`coalesce(sum(posted_amount),0)::text`, p: sql<string>`coalesce(sum(precise_amount),0)::text` }).from(accruals).where(and(eq(accruals.agreementId, agreementId), eq(accruals.kind, kind)));
  return dec(r[0].s);
}

/**
 * Accrue and post interest for an agreement up to `upTo` (exclusive).
 * Returns the number of journal entries created.
 */
export async function accrueAgreement(db: Executor, agreementId: string, upTo: BizDate): Promise<number> {
  const [a] = await db.select().from(fundingAgreements).where(eq(fundingAgreements.id, agreementId));
  if (!a || !a.startDate) return 0;
  if (!LIVE_STATUSES.includes(a.status as never) && a.status !== "fully_settled") return 0;
  const from = a.lastAccrualDate ?? a.startDate;
  if (upTo <= from) return 0;
  const [ver] = await db.select().from(agreementVersions).where(eq(agreementVersions.id, a.currentVersionId!));
  const terms = ver.terms as AgreementTerms;
  let created = 0;
  let cursor = from;
  for (const b of chunkBoundaries(terms, from, upTo)) {
    const { total: chunkPrecise, parts } = await preciseAccrual(db, agreementId, cursor, b);
    const cumPrecise = (await db.select({ p: sql<string>`coalesce(sum(precise_amount),0)::text` }).from(accruals).where(and(eq(accruals.agreementId, agreementId), eq(accruals.kind, "interest"))))[0].p;
    const alreadyPosted = await postedInterestTotal(db, agreementId, "interest");
    const target = roundMoney(dec(cumPrecise).plus(chunkPrecise), a.currency);
    const posting = target.minus(alreadyPosted);
    const key = `int:${agreementId}:${cursor}:${b}`;
    const [run] = await db
      .insert(calculationRuns)
      .values({ agreementId, kind: "accrual", ruleVersion: RULE_VERSION, asOf: addDays(b, -1), inputs: { from: cursor, to: b }, outputs: { precise: chunkPrecise.toFixed(10), posted: posting.toFixed(2), parts } })
      .returning();
    let entryId: string | null = null;
    if (!posting.isZero()) {
      const je = await postJournal(db, {
        postingKey: key,
        entityId: a.entityId,
        agreementId,
        investorId: a.investorId,
        currency: a.currency,
        category: "interest_accrual",
        effectiveDate: addDays(b, -1),
        description: `Interest accrued ${cursor} to ${addDays(b, -1)}`,
        calculationRunId: run.id,
        lines: posting.gt(0)
          ? [
              { account: ACCOUNTS.INTEREST_EXPENSE, debit: posting },
              { account: ACCOUNTS.INTEREST_PAYABLE, credit: posting },
            ]
          : [
              { account: ACCOUNTS.INTEREST_PAYABLE, debit: posting.abs() },
              { account: ACCOUNTS.INTEREST_EXPENSE, credit: posting.abs() },
            ],
      });
      entryId = je.id;
      if (je.created) created++;
    }
    await db
      .insert(accruals)
      .values({ agreementId, accrualKey: key, kind: "interest", periodStart: cursor, periodEnd: b, preciseAmount: chunkPrecise.toFixed(10), postedAmount: posting.toFixed(2), breakdown: { parts }, calculationRunId: run.id, journalEntryId: entryId })
      .onConflictDoNothing({ target: accruals.accrualKey });

    // Discount amortisation
    const disc = amortiseDiscount(terms, cursor, b);
    if (disc.gt(0)) {
      const amt = roundMoney(disc, a.currency);
      if (amt.gt(0)) {
        const dk = `disc:${agreementId}:${cursor}:${b}`;
        const je = await postJournal(db, {
          postingKey: dk,
          entityId: a.entityId,
          agreementId,
          investorId: a.investorId,
          currency: a.currency,
          category: "discount_amortisation",
          effectiveDate: addDays(b, -1),
          description: `Upfront discount amortised ${cursor} to ${addDays(b, -1)}`,
          lines: [
            { account: ACCOUNTS.DISCOUNT_EXPENSE, debit: amt },
            { account: ACCOUNTS.PREPAID_DISCOUNT, credit: amt },
          ],
        });
        await db.insert(accruals).values({ agreementId, accrualKey: dk, kind: "discount_amortisation", periodStart: cursor, periodEnd: b, preciseAmount: disc.toFixed(10), postedAmount: amt.toFixed(2), breakdown: {}, journalEntryId: je.id }).onConflictDoNothing();
        if (je.created) created++;
      }
    }

    // Contractual capitalisation on compounding dates / moratorium end / capitalise-interest periods
    const mor = terms.repayment.moratorium;
    const morCapEnd = mor?.months && mor.interestTreatment === "capitalise" ? addMonths(terms.startDate, mor.months) : null;
    const periodEnds = terms.interest.interestPayment === "capitalise" ? (await currentInstalments(db, agreementId)).map((i) => i.periodEnd) : [];
    if (isCompoundingDate(terms, b) || morCapEnd === b || periodEnds.includes(b)) {
      const bal = await agreementBalances(db, agreementId, addDays(b, -1));
      const cap = dec(bal.interestPayable);
      if (cap.gt(0)) {
        const je = await postJournal(db, {
          postingKey: `cap:${agreementId}:${b}`,
          entityId: a.entityId,
          agreementId,
          investorId: a.investorId,
          currency: a.currency,
          category: "capitalisation",
          effectiveDate: b,
          description: `Contractual capitalisation of unpaid interest on ${b}`,
          lines: [
            { account: ACCOUNTS.INTEREST_PAYABLE, debit: cap },
            { account: ACCOUNTS.PRINCIPAL, credit: cap },
          ],
        });
        if (je.created) created++;
      }
    }
    cursor = b;
  }
  await db.update(fundingAgreements).set({ lastAccrualDate: upTo }).where(eq(fundingAgreements.id, agreementId));
  return created;
}

/**
 * After a backdated principal event, recompute cumulative interest to the last
 * accrual date and post the difference as an adjustment accrual.
 */
export async function trueUpAccruals(db: Executor, agreementId: string, reasonKey: string): Promise<string | null> {
  const [a] = await db.select().from(fundingAgreements).where(eq(fundingAgreements.id, agreementId));
  if (!a?.lastAccrualDate || !a.startDate) return null;
  const { total } = await preciseAccrual(db, agreementId, a.startDate, a.lastAccrualDate);
  const posted = await postedInterestTotal(db, agreementId, "interest");
  const target = roundMoney(total, a.currency);
  const diffAmt = target.minus(posted);
  const precisePosted = (await db.select({ p: sql<string>`coalesce(sum(precise_amount),0)::text` }).from(accruals).where(and(eq(accruals.agreementId, agreementId), eq(accruals.kind, "interest"))))[0].p;
  const preciseDiff = total.minus(precisePosted);
  if (diffAmt.isZero() && preciseDiff.abs().lt("0.0000001")) return null;
  const key = `int-trueup:${agreementId}:${reasonKey}`;
  let entryId: string | null = null;
  if (!diffAmt.isZero()) {
    const je = await postJournal(db, {
      postingKey: key,
      entityId: a.entityId,
      agreementId,
      investorId: a.investorId,
      currency: a.currency,
      category: "interest_accrual",
      effectiveDate: addDays(a.lastAccrualDate, -1),
      description: `Interest accrual true-up after backdated event`,
      lines: diffAmt.gt(0)
        ? [
            { account: ACCOUNTS.INTEREST_EXPENSE, debit: diffAmt },
            { account: ACCOUNTS.INTEREST_PAYABLE, credit: diffAmt },
          ]
        : [
            { account: ACCOUNTS.INTEREST_PAYABLE, debit: diffAmt.abs() },
            { account: ACCOUNTS.INTEREST_EXPENSE, credit: diffAmt.abs() },
          ],
    });
    entryId = je.id;
  }
  await db
    .insert(accruals)
    .values({ agreementId, accrualKey: key, kind: "interest", periodStart: a.startDate, periodEnd: a.lastAccrualDate, preciseAmount: preciseDiff.toFixed(10), postedAmount: diffAmt.toFixed(2), breakdown: { trueUp: true }, journalEntryId: entryId })
    .onConflictDoNothing();
  return entryId;
}

/** Interest accrued but not yet posted, from the last accrual date to `asOf` (inclusive). Informational only. */
export async function unpostedAccrual(db: Executor, agreementId: string, asOf: BizDate = today()): Promise<string> {
  const [a] = await db.select().from(fundingAgreements).where(eq(fundingAgreements.id, agreementId));
  if (!a?.startDate) return "0.00";
  const from = a.lastAccrualDate ?? a.startDate;
  const to = addDays(asOf, 1);
  if (to <= from) return "0.00";
  const { total } = await preciseAccrual(db, agreementId, from, to);
  return roundMoney(total, a.currency).toFixed(2);
}

/** Post contractual fees on their due dates. */
export async function postDueFees(db: Executor, agreementId: string, asOf: BizDate): Promise<number> {
  const [a] = await db.select().from(fundingAgreements).where(eq(fundingAgreements.id, agreementId));
  const [ver] = await db.select().from(agreementVersions).where(eq(agreementVersions.id, a.currentVersionId!));
  const terms = ver.terms as AgreementTerms;
  let n = 0;
  for (const [idx, f] of (terms.fees ?? []).entries()) {
    const due = f.dueDate ?? terms.startDate;
    if (due > asOf || dec(f.amount).lte(0)) continue;
    const je = await postJournal(db, {
      postingKey: `fee:${agreementId}:${idx}:${due}`,
      entityId: a.entityId,
      agreementId,
      investorId: a.investorId,
      currency: a.currency,
      category: "fee_charge",
      effectiveDate: due,
      description: `Contractual fee: ${f.name}`,
      lines: [
        { account: ACCOUNTS.FEES_EXPENSE, debit: f.amount },
        { account: ACCOUNTS.FEES_PAYABLE, credit: f.amount },
      ],
    });
    if (je.created) n++;
  }
  return n;
}

/** Default/overdue interest on overdue instalments, posted incrementally per day range. */
export async function postOverdueCharges(db: Executor, agreementId: string, asOf: BizDate): Promise<number> {
  const [a] = await db.select().from(fundingAgreements).where(eq(fundingAgreements.id, agreementId));
  const [ver] = await db.select().from(agreementVersions).where(eq(agreementVersions.id, a.currentVersionId!));
  const terms = ver.terms as AgreementTerms;
  const rule = terms.interest.overdue;
  if (!rule) return 0;
  let n = 0;
  const overdue = await db.select().from(scheduleInstalments).where(and(eq(scheduleInstalments.agreementId, agreementId), eq(scheduleInstalments.status, "overdue")));
  for (const i of overdue) {
    const unpaid = dec(i.totalDue).minus(i.principalPaid).minus(i.interestPaid).minus(i.feesPaid).minus(i.waived);
    if (unpaid.lte(0)) continue;
    const [last] = await db.select().from(accruals).where(and(eq(accruals.agreementId, agreementId), eq(accruals.kind, "penalty"), sql`${accruals.breakdown}->>'instalmentId' = ${i.id}`)).orderBy(desc(accruals.periodEnd)).limit(1);
    if (rule.kind === "charge") {
      if (last) continue;
      const c = overdueCharge(rule, unpaid.toFixed(2), i.dueDate, asOf, terms.interest.dayCount);
      if (c.amount.lte(0)) continue;
      const key = `pen:${i.id}:charge`;
      const je = await postJournal(db, {
        postingKey: key, entityId: a.entityId, agreementId, investorId: a.investorId, currency: a.currency, category: "penalty_accrual", effectiveDate: asOf,
        description: `Late payment charge on instalment #${i.seq} due ${i.dueDate}`,
        lines: [{ account: ACCOUNTS.PENALTY_EXPENSE, debit: c.amount }, { account: ACCOUNTS.PENALTY_PAYABLE, credit: c.amount }],
      });
      await db.insert(accruals).values({ agreementId, accrualKey: key, kind: "penalty", periodStart: i.dueDate, periodEnd: asOf, preciseAmount: c.amount.toFixed(10), postedAmount: c.amount.toFixed(2), breakdown: { instalmentId: i.id, rule }, journalEntryId: je.id }).onConflictDoNothing();
      n++;
      continue;
    }
    const startFrom = last ? last.periodEnd : addDays(i.dueDate, rule.graceDays);
    if (asOf <= startFrom) continue;
    const c = overdueCharge({ ...rule, graceDays: 0 }, unpaid.toFixed(2), startFrom, asOf, terms.interest.dayCount);
    const amt = roundMoney(c.amount, a.currency);
    if (amt.lte(0)) continue;
    const key = `pen:${i.id}:${startFrom}:${asOf}`;
    const je = await postJournal(db, {
      postingKey: key, entityId: a.entityId, agreementId, investorId: a.investorId, currency: a.currency, category: "penalty_accrual", effectiveDate: addDays(asOf, -1),
      description: `Default interest on instalment #${i.seq} (${c.days} days on ${unpaid.toFixed(2)})`,
      lines: [{ account: ACCOUNTS.PENALTY_EXPENSE, debit: amt }, { account: ACCOUNTS.PENALTY_PAYABLE, credit: amt }],
    });
    await db.insert(accruals).values({ agreementId, accrualKey: key, kind: "penalty", periodStart: startFrom, periodEnd: asOf, preciseAmount: c.amount.toFixed(10), postedAmount: amt.toFixed(2), breakdown: { instalmentId: i.id, unpaid: unpaid.toFixed(2), days: c.days }, journalEntryId: je.id }).onConflictDoNothing();
    if (je.created) n++;
  }
  return n;
}

export { sum };
