import { D, type Dec, dec, roundMoney, moneyStr, preciseStr, sum } from "../money";
import {
  type BizDate,
  PERIODS_PER_YEAR,
  addDays,
  addMonths,
  addPeriod,
  adjustBusinessDay,
  daysBetween,
} from "../dates";
import { yearFraction } from "./daycount";
import { effectiveAnnualRate, interestOn, rateAt, rateChangeDates } from "./rates";
import {
  type AgreementTerms,
  type CompoundingFrequency,
  type Instalment,
  type IntervalPart,
  RULE_VERSION,
  type Schedule,
  BASIS_LABELS,
  DAY_COUNT_LABELS,
  PATTERN_LABELS,
  REGIME_LABELS,
} from "./types";
import { validateTerms } from "./validate";

/** Unadjusted period end dates for the schedule (last = maturity). */
export function periodEnds(terms: AgreementTerms): BizDate[] {
  const r = terms.repayment;
  if (r.pattern === "custom" && r.customPrincipal?.length) {
    const dates = [...new Set(r.customPrincipal.map((c) => c.date))].sort();
    if (dates[dates.length - 1] < terms.maturityDate) dates.push(terms.maturityDate);
    return dates;
  }
  const out: BizDate[] = [];
  const anchor = r.firstDueDate ?? addPeriod(terms.startDate, r.frequency, 1, r.endOfMonth);
  for (let k = 0; k < 5000; k++) {
    const d = k === 0 ? anchor : addPeriod(anchor, r.frequency, k, r.endOfMonth);
    if (d >= terms.maturityDate) break;
    out.push(d);
  }
  out.push(terms.maturityDate);
  return out;
}

function compoundingDates(start: BizDate, end: BizDate, f: CompoundingFrequency): BizDate[] {
  if (f === "none") return [];
  const out: BizDate[] = [];
  if (f === "daily") {
    for (let d = addDays(start, 1); d <= end; d = addDays(d, 1)) out.push(d);
    return out;
  }
  const months = { monthly: 1, quarterly: 3, half_yearly: 6, annual: 12 }[f];
  for (let k = 1; k < 2000; k++) {
    const d = addMonths(start, months * k, false);
    if (d > end) break;
    out.push(d);
  }
  return out;
}

function annuity(balance: Dec, r: Dec, n: number, target: Dec = new D(0)): Dec {
  if (n <= 0) return balance;
  if (r.isZero()) return balance.minus(target).div(n);
  const disc = new D(1).plus(r).pow(-n);
  return balance.minus(target.times(disc)).times(r).div(new D(1).minus(disc));
}

export interface ScheduleOptions {
  /** Regenerate from this date using `openingBalance` (amendments; earlier instalments are preserved elsewhere). */
  regenerateFrom?: BizDate;
  openingBalance?: string;
  /** Skip validation (caller already validated). */
  trusted?: boolean;
}

/**
 * Deterministic projected schedule. Intervals are split at every disbursement,
 * rate reset and compounding event; interest = balance × annual rate × day-count
 * fraction on each sub-interval, kept at full precision and rounded to the
 * currency minor unit only when an amount becomes due.
 */
export function generateSchedule(terms: AgreementTerms, opts: ScheduleOptions = {}): Schedule {
  if (!opts.trusted) {
    const v = validateTerms(terms);
    if (!v.ok) throw new Error(`Invalid agreement terms: ${v.errors.join("; ")}`);
  }
  const cur = terms.currency;
  const { interest: it, repayment: rp } = terms;
  const holidays = new Set(rp.holidays ?? []);
  const ppy = PERIODS_PER_YEAR[rp.frequency];
  const allEnds = periodEnds(terms);
  const regenFrom = opts.regenerateFrom;
  const ends = regenFrom ? allEnds.filter((e) => e > regenFrom) : allEnds;
  const firstStart = regenFrom ?? terms.startDate;

  const tranches = (terms.tranches?.length ? terms.tranches : [{ date: terms.startDate, amount: terms.principal }])
    .map((t) => ({ date: t.date, amount: dec(t.amount) }))
    .filter((t) => !regenFrom || t.date > regenFrom)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  let trancheIdx = 0;

  const morEnd = rp.moratorium && rp.moratorium.months > 0 ? addMonths(terms.startDate, rp.moratorium.months) : null;
  const inMoratorium = (periodEnd: BizDate) => morEnd !== null && periodEnd <= morEnd;
  const principalMor = rp.moratorium && (rp.moratorium.type === "principal" || rp.moratorium.type === "both");
  const interestMor = rp.moratorium && (rp.moratorium.type === "interest" || rp.moratorium.type === "both");
  const amortizingPeriods = ends.filter((e) => !(principalMor && inMoratorium(e))).length;

  const compDates = new Set(it.basis === "compound" ? compoundingDates(terms.startDate, terms.maturityDate, it.compounding) : []);
  const customByDate = new Map<BizDate, Dec>();
  for (const c of rp.customPrincipal ?? []) customByDate.set(c.date, (customByDate.get(c.date) ?? new D(0)).plus(c.amount));

  let balance = regenFrom ? dec(opts.openingBalance ?? "0") : new D(0);
  let flatBase = balance;
  let carriedInterest = new D(0); // accrued, not yet due (deferred / moratorium-accrue / rounding residue)
  let morCapitalise = new D(0);
  let emi: Dec | null = null;
  let emiRate: Dec | null = null;
  let amortIndex = 0;
  let totalCapitalised = new D(0);
  const instalments: Instalment[] = [];

  const discount = dec(it.upfrontDiscount ?? "0");
  const isFlatEmi = rp.pattern === "emi" && it.basis === "flat";

  let ps = firstStart;
  ends.forEach((pe, idx) => {
    const isLast = idx === ends.length - 1;
    const openingPrincipal = balance;
    let disbursed = new D(0);
    const flags: string[] = [];
    const parts: IntervalPart[] = [];
    let accrued = new D(0);
    let capitalisedThisPeriod = new D(0);

    // sub-interval boundaries
    const cuts = new Set<BizDate>([ps, pe]);
    for (const t of tranches) if (t.date > ps && t.date < pe) cuts.add(t.date);
    for (const d of rateChangeDates(it.regime, ps, pe)) cuts.add(d);
    for (const d of compDates) if (d > ps && d < pe) cuts.add(d);
    if (morEnd && morEnd > ps && morEnd < pe) cuts.add(morEnd);
    const bounds = [...cuts].sort();

    for (let b = 0; b < bounds.length - 1; b++) {
      const a = bounds[b];
      const z = bounds[b + 1];
      while (trancheIdx < tranches.length && tranches[trancheIdx].date <= a) {
        balance = balance.plus(tranches[trancheIdx].amount);
        flatBase = flatBase.plus(tranches[trancheIdx].amount);
        disbursed = disbursed.plus(tranches[trancheIdx].amount);
        trancheIdx++;
      }
      const yf = yearFraction(a, z, it.dayCount, terms.maturityDate);
      const base = it.basis === "flat" ? flatBase : balance;
      let interest = new D(0);
      let rate = rateAt(it.regime, a, base);
      let note: string | undefined;
      if (rp.moratorium?.interestTreatment === "waive" && morEnd && a < morEnd) {
        note = "moratorium: interest waived";
      } else {
        const res = interestOn(it.regime, a, base, yf);
        interest = res.interest;
        rate = res.rate;
      }
      accrued = accrued.plus(interest);
      const prev = parts[parts.length - 1];
      if (it.compounding === "daily" && prev && prev.rate === preciseStr(rate, 10) && !note) {
        prev.end = z;
        prev.days += daysBetween(a, z);
        prev.yearFraction = preciseStr(dec(prev.yearFraction).plus(yf), 10);
        prev.interest = preciseStr(dec(prev.interest).plus(interest), 10);
        prev.note = "daily compounding (merged)";
      } else {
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
      // contractual compounding inside the period: capitalise unpaid interest
      if (compDates.has(z) && z < pe) {
        const cap = carriedInterest.plus(accrued);
        balance = balance.plus(cap);
        capitalisedThisPeriod = capitalisedThisPeriod.plus(cap);
        carriedInterest = new D(0);
        accrued = new D(0);
      }
    }

    // ---- admin interest override for this exact period
    const override = it.periodOverrides?.find((o) => o.periodStart === ps && o.periodEnd === pe);
    if (override) {
      parts.push({ start: ps, end: pe, days: daysBetween(ps, pe), balance: "0", rate: "0", yearFraction: "0", interest: preciseStr(dec(override.amount).minus(accrued), 10), note: "interest override adjustment" });
      accrued = dec(override.amount);
      flags.push("interest_overridden");
    }

    // ---- interest due at period end
    let interestDue = new D(0);
    const periodInterest = accrued;
    const moratoriumPeriod = inMoratorium(pe);
    if (moratoriumPeriod && interestMor) {
      if (rp.moratorium!.interestTreatment === "capitalise") morCapitalise = morCapitalise.plus(accrued);
      else carriedInterest = carriedInterest.plus(accrued);
      flags.push("interest_moratorium");
    } else if (it.basis === "compound" && compDates.has(pe) && !isLast && it.interestPayment !== "periodic") {
      const cap = carriedInterest.plus(accrued);
      balance = balance.plus(cap);
      capitalisedThisPeriod = capitalisedThisPeriod.plus(cap);
      carriedInterest = new D(0);
      flags.push("interest_compounded");
    } else if (it.interestPayment === "deferred" && !isLast) {
      carriedInterest = carriedInterest.plus(accrued);
      flags.push("interest_deferred");
    } else if (it.interestPayment === "capitalise" && !isLast) {
      balance = balance.plus(accrued);
      capitalisedThisPeriod = capitalisedThisPeriod.plus(accrued);
      flags.push("interest_capitalised");
    } else {
      const owed = carriedInterest.plus(accrued);
      interestDue = roundMoney(owed, cur);
      carriedInterest = owed.minus(interestDue); // rounding residue carries forward
    }
    if (isLast && !carriedInterest.isZero()) {
      const owed = interestDue.plus(carriedInterest);
      interestDue = roundMoney(owed, cur);
      carriedInterest = new D(0);
    }
    // end of moratorium capitalisation
    if (moratoriumPeriod && morCapitalise.gt(0) && !inMoratorium(ends[idx + 1] ?? "9999-12-31")) {
      balance = balance.plus(morCapitalise);
      capitalisedThisPeriod = capitalisedThisPeriod.plus(morCapitalise);
      flags.push("moratorium_capitalised");
      morCapitalise = new D(0);
    }
    totalCapitalised = totalCapitalised.plus(capitalisedThisPeriod);

    // ---- principal due
    let principalDue = new D(0);
    const remaining = amortizingPeriods - amortIndex;
    const principalHoliday = principalMor && moratoriumPeriod;
    if (principalHoliday) {
      flags.push("principal_moratorium");
    } else {
      const periodRate = rateAt(it.regime, ps, balance).div(ppy);
      if (isLast) {
        principalDue = balance;
      } else if (rp.pattern === "equal_principal" || isFlatEmi) {
        principalDue = roundMoney(balance.div(remaining), cur);
      } else if (rp.pattern === "emi" || rp.pattern === "balloon") {
        const target = rp.pattern === "balloon" ? dec(rp.balloonAmount) : new D(0);
        if (emi === null || emiRate === null || !emiRate.eq(periodRate) || disbursed.gt(0)) {
          const recalculated = emi !== null;
          emi = roundMoney(annuity(balance, periodRate, remaining, target), cur);
          emiRate = periodRate;
          if (recalculated) flags.push("instalment_recalculated");
        }
        // Ordinary periods: instalment = EMI exactly. If interest carried from a moratorium is
        // being paid this period, only the current period's interest reduces the principal portion.
        const carriedPortion = interestDue.minus(roundMoney(periodInterest, cur)).abs();
        principalDue = carriedPortion.gt(new D(1)) ? emi!.minus(roundMoney(periodInterest, cur)) : emi!.minus(interestDue);
        if (principalDue.lt(0)) principalDue = new D(0);
      } else if (rp.pattern === "custom") {
        principalDue = customByDate.get(pe) ?? new D(0);
      }
      if (principalDue.gt(balance)) principalDue = balance;
      amortIndex++;
    }
    balance = balance.minus(principalDue);

    const feesDue = sum(
      (terms.fees ?? [])
        .filter((f) => (f.dueDate ? f.dueDate > ps && f.dueDate <= pe : idx === 0))
        .map((f) => f.amount),
    );
    const dueDate = adjustBusinessDay(pe, rp.businessDay, holidays);
    if (dueDate !== pe) flags.push("business_day_adjusted");
    if (isLast) flags.push("final_instalment");

    instalments.push({
      seq: idx + 1,
      periodStart: ps,
      periodEnd: pe,
      dueDate,
      openingPrincipal: moneyStr(openingPrincipal, cur),
      disbursed: moneyStr(disbursed, cur),
      principalDue: moneyStr(principalDue, cur),
      interestDue: moneyStr(interestDue, cur),
      interestAccrued: preciseStr(periodInterest, 6),
      interestCapitalised: preciseStr(capitalisedThisPeriod, 6),
      feesDue: moneyStr(feesDue, cur),
      totalDue: moneyStr(principalDue.plus(interestDue).plus(feesDue), cur),
      closingPrincipal: moneyStr(balance, cur),
      rate: preciseStr(rateAt(it.regime, ps, openingPrincipal.gt(0) ? openingPrincipal : dec(terms.principal)), 10),
      flags,
      parts,
    });
    ps = pe;
  });

  const totalPrincipal = sum(instalments.map((i) => i.principalDue));
  const totalInterestDue = sum(instalments.map((i) => i.interestDue));
  const totalFees = sum(instalments.map((i) => i.feesDue));
  const capitalisedRounded = roundMoney(totalCapitalised, cur);
  const nominal = rateAt(it.regime, terms.startDate, dec(terms.principal));
  const grossPrincipal = dec(terms.principal);
  const netCash = grossPrincipal.minus(discount);
  let effective = effectiveAnnualRate(nominal, it.compounding);
  if (discount.gt(0)) {
    const years = yearFraction(terms.startDate, terms.maturityDate, it.dayCount, terms.maturityDate);
    const totalCost = discount.plus(totalInterestDue);
    effective = years.gt(0) ? totalCost.div(netCash).div(years) : new D(0);
  }

  const assumptions = [
    `Rule version ${RULE_VERSION}.`,
    `${BASIS_LABELS[it.basis]}; ${REGIME_LABELS[it.regime.kind]}; ${DAY_COUNT_LABELS[it.dayCount]} day count.`,
    `${PATTERN_LABELS[rp.pattern]}, ${rp.frequency.replace("_", "-")} periods${rp.endOfMonth ? " with end-of-month roll" : ""}.`,
    "Interest accrues on the half-open interval [start, end): the disbursement day accrues; the repayment day does not.",
    "Interest is computed at 40-digit precision and rounded half-up to the currency minor unit when it falls due; rounding residue carries to the next instalment.",
    it.compounding !== "none" ? `Unpaid interest is capitalised on ${it.compounding.replace("_", "-")} compounding dates.` : "No compounding.",
    rp.businessDay !== "none" ? `Due dates move by the ${rp.businessDay.replace("_", " ")} business-day convention (weekends and listed holidays).` : "Due dates are not adjusted for business days.",
    rp.moratorium?.months ? `${rp.moratorium.months}-month ${rp.moratorium.type} moratorium; interest during moratorium is ${rp.moratorium.interestTreatment === "accrue" ? "accrued and paid after" : rp.moratorium.interestTreatment === "waive" ? "waived" : "capitalised at the end"}.` : "No moratorium.",
    discount.gt(0) ? `Upfront discount of ${moneyStr(discount, cur)} is deducted on receipt: net cash advanced ${moneyStr(netCash, cur)} against gross principal ${moneyStr(grossPrincipal, cur)}.` : "",
    "This is a projection of contractual obligations, not a record of actual receipts or a guarantee of returns.",
  ].filter(Boolean);

  const emiAmount =
    rp.pattern === "emi" && instalments.length > 1
      ? instalments.find((i) => !i.flags.includes("principal_moratorium") && !i.flags.includes("interest_moratorium"))?.totalDue
      : undefined;

  return {
    ruleVersion: RULE_VERSION,
    currency: cur,
    instalments,
    totals: {
      principal: moneyStr(totalPrincipal, cur),
      interest: moneyStr(totalInterestDue.plus(capitalisedRounded), cur),
      fees: moneyStr(totalFees, cur),
      total: moneyStr(totalPrincipal.plus(totalInterestDue).plus(totalFees), cur),
      capitalised: moneyStr(capitalisedRounded, cur),
      netCashAdvanced: moneyStr(netCash, cur),
      grossPrincipal: moneyStr(grossPrincipal, cur),
    },
    nominalAnnualRate: preciseStr(nominal, 10),
    effectiveAnnualRate: preciseStr(effective, 10),
    emiAmount,
    assumptions,
  };
}
