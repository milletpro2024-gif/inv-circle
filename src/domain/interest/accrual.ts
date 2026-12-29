import { D, type Dec, dec, moneyStr, preciseStr } from "../money";
import { type BizDate, addDays, addMonths, daysBetween, maxDate, minDate } from "../dates";
import { yearFraction } from "./daycount";
import { interestOn, rateAt, rateChangeDates } from "./rates";
import type { AgreementTerms, IntervalPart, OverdueRule } from "./types";

export type PrincipalEventKind = "disbursement" | "repayment" | "capitalisation" | "adjustment";

export interface PrincipalEvent {
  date: BizDate;
  kind: PrincipalEventKind;
  /** Signed change to outstanding principal (+ advance/capitalise, − repay). */
  delta: string;
}

export interface AccrualResult {
  from: BizDate;
  to: BizDate;
  /** Full-precision accrued interest for [from, to). */
  amount: string;
  /** Rounded to currency minor unit for posting. */
  postingAmount: string;
  parts: IntervalPart[];
}

/**
 * Actual accrual over [from, to) driven by posted principal events.
 * An event dated d changes the balance from d onwards (d accrues on the new balance).
 */
export function accrueActual(terms: AgreementTerms, events: PrincipalEvent[], from: BizDate, to: BizDate): AccrualResult {
  const it = terms.interest;
  const sorted = [...events].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const parts: IntervalPart[] = [];
  let total = new D(0);
  if (to <= from) return { from, to, amount: "0", postingAmount: "0", parts };

  const morEnd = terms.repayment.moratorium?.months ? addMonths(terms.startDate, terms.repayment.moratorium.months) : null;
  const waiveDuringMor = terms.repayment.moratorium?.interestTreatment === "waive";
  // Ordinary interest continues on any principal still outstanding after maturity.
  const end = to;

  const cuts = new Set<BizDate>([from, end]);
  for (const e of sorted) if (e.date > from && e.date < end) cuts.add(e.date);
  for (const d of rateChangeDates(it.regime, from, end)) cuts.add(d);
  if (morEnd && morEnd > from && morEnd < end) cuts.add(morEnd);
  const bounds = [...cuts].sort();

  for (let k = 0; k < bounds.length - 1; k++) {
    const a = bounds[k];
    const z = bounds[k + 1];
    let balance = new D(0);
    let flatBase = new D(0);
    for (const e of sorted) {
      if (e.date > a) break;
      balance = balance.plus(e.delta);
      if (e.kind === "disbursement") flatBase = flatBase.plus(e.delta);
    }
    const base = it.basis === "flat" ? (balance.gt(0) ? flatBase : new D(0)) : balance;
    const yf = yearFraction(a, z, it.dayCount, terms.maturityDate);
    let interest = new D(0);
    let rate = rateAt(it.regime, a, base);
    let note: string | undefined;
    if (waiveDuringMor && morEnd && a < morEnd) note = "moratorium: interest waived";
    else if (base.gt(0)) {
      const r = interestOn(it.regime, a, base, yf);
      interest = r.interest;
      rate = r.rate;
    }
    total = total.plus(interest);
    parts.push({
      start: a,
      end: z,
      days: daysBetween(a, z),
      balance: preciseStr(base, 6),
      rate: preciseStr(rate, 10),
      yearFraction: preciseStr(yf, 10),
      interest: preciseStr(interest, 10),
      note,
    });
  }
  // Admin interest overrides: once a period [periodStart, periodEnd) has fully accrued,
  // post the difference so that period's total equals the agreed amount exactly.
  for (const o of it.periodOverrides ?? []) {
    if (!(o.periodEnd > from && o.periodEnd <= end)) continue;
    const plain: AgreementTerms = { ...terms, interest: { ...it, periodOverrides: null } };
    const calculated = accrueActual(plain, events, o.periodStart, o.periodEnd);
    const delta = dec(o.amount).minus(calculated.amount);
    if (delta.isZero()) continue;
    total = total.plus(delta);
    parts.push({ start: o.periodStart, end: o.periodEnd, days: daysBetween(o.periodStart, o.periodEnd), balance: "0", rate: "0", yearFraction: "0", interest: preciseStr(delta, 10), note: "interest override adjustment" });
  }
  return { from, to: end, amount: preciseStr(total, 10), postingAmount: moneyStr(total, terms.currency), parts };
}

/** Straight-line amortisation of an upfront discount over [from, to). */
export function amortiseDiscount(terms: AgreementTerms, from: BizDate, to: BizDate): Dec {
  const disc = dec(terms.interest.upfrontDiscount ?? "0");
  if (disc.lte(0) || to <= from) return new D(0);
  const totalDays = daysBetween(terms.startDate, terms.maturityDate);
  const a = maxDate(from, terms.startDate);
  const z = minDate(to, terms.maturityDate);
  if (z <= a) return new D(0);
  return disc.times(daysBetween(a, z)).div(totalDays);
}

/**
 * Default/overdue interest on an amount past due since `dueDate`, after the
 * grace period, up to (but excluding) `asOf`.
 */
export function overdueCharge(rule: OverdueRule | null | undefined, amount: string, dueDate: BizDate, asOf: BizDate, dayCount: AgreementTerms["interest"]["dayCount"]): { amount: Dec; days: number } {
  if (!rule || dec(amount).lte(0)) return { amount: new D(0), days: 0 };
  const startPenalty = addDays(dueDate, rule.graceDays);
  if (asOf <= startPenalty) return { amount: new D(0), days: 0 };
  const days = daysBetween(startPenalty, asOf);
  if (rule.kind === "charge") return { amount: dec(rule.amount), days };
  return { amount: dec(amount).times(rule.annualRate).times(yearFraction(startPenalty, asOf, dayCount)), days };
}
