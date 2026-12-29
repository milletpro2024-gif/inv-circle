import { D, type Dec, dec } from "../money";
import type { BizDate } from "../dates";
import type { CompoundingFrequency, RatePeriod, RateRegime, RateReset } from "./types";

const PERIOD_MULT: Record<RatePeriod, number> = {
  annual: 1,
  half_yearly: 2,
  quarterly: 4,
  monthly: 12,
  weekly: 52,
  daily: 365,
};

/** Convert a quoted periodic rate into a nominal annual rate (simple annualisation). */
export function annualiseQuoted(rate: string, period: RatePeriod = "annual"): Dec {
  return dec(rate).times(PERIOD_MULT[period]);
}

export const COMPOUNDS_PER_YEAR: Record<CompoundingFrequency, number> = {
  none: 0,
  daily: 365,
  monthly: 12,
  quarterly: 4,
  half_yearly: 2,
  annual: 1,
};

/** Effective annual rate from a nominal annual rate: (1 + r/m)^m - 1. */
export function effectiveAnnualRate(nominal: Dec | string, compounding: CompoundingFrequency): Dec {
  const m = COMPOUNDS_PER_YEAR[compounding];
  const r = dec(nominal);
  if (!m) return r;
  return new D(1).plus(r.div(m)).pow(m).minus(1);
}

function resetAt(resets: RateReset[], date: BizDate): RateReset | undefined {
  let found: RateReset | undefined;
  for (const r of [...resets].sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1))) {
    if (r.effectiveFrom <= date) found = r;
  }
  return found;
}

function clamp(v: Dec, floor?: string | null, cap?: string | null): Dec {
  let out = v;
  if (floor !== undefined && floor !== null && floor !== "" && out.lt(floor)) out = dec(floor);
  if (cap !== undefined && cap !== null && cap !== "" && out.gt(cap)) out = dec(cap);
  return out;
}

/**
 * Nominal annual rate on `date`. For tiered regimes `balance` selects the
 * slab (whole-balance) or produces a blended marginal rate.
 */
export function rateAt(regime: RateRegime, date: BizDate, balance?: Dec): Dec {
  switch (regime.kind) {
    case "zero":
      return new D(0);
    case "fixed":
      return annualiseQuoted(regime.rate, regime.period ?? "annual");
    case "floating": {
      const r = resetAt(regime.resets, date);
      if (!r) return new D(0);
      return clamp(dec(r.benchmarkRate).plus(regime.spread), regime.floor, regime.cap);
    }
    case "step": {
      const s = [...regime.steps]
        .sort((a, b) => (a.from < b.from ? -1 : 1))
        .filter((st) => st.from <= date && (!st.to || date < st.to))
        .pop();
      return s ? dec(s.rate) : new D(0);
    }
    case "custom": {
      const row = [...regime.rows].sort((a, b) => (a.from < b.from ? -1 : 1)).filter((r) => r.from <= date).pop();
      if (!row) return new D(0);
      if (row.rate !== undefined && row.rate !== null && row.rate !== "") return dec(row.rate);
      const bm = resetAt(regime.benchmarkResets ?? [], date);
      const base = bm ? dec(bm.benchmarkRate) : new D(0);
      return base.times(row.benchmarkMultiplier ?? "1").plus(row.add ?? "0");
    }
    case "tiered": {
      const bal = balance ?? new D(0);
      if (bal.lte(0)) return dec(regime.slabs[0]?.rate ?? "0");
      if (regime.mode === "whole") return dec(slabFor(regime.slabs, bal).rate);
      return tieredInterest(regime.slabs, bal, new D(1)).div(bal);
    }
  }
}

function slabFor(slabs: { upTo: string | null; rate: string }[], balance: Dec) {
  for (const s of slabs) {
    if (s.upTo === null || balance.lte(s.upTo)) return s;
  }
  return slabs[slabs.length - 1];
}

/** Marginal slab interest for one unit of year fraction scaled by `yf`. */
export function tieredInterest(slabs: { upTo: string | null; rate: string }[], balance: Dec, yf: Dec): Dec {
  let remaining = balance;
  let lower = new D(0);
  let total = new D(0);
  for (const s of slabs) {
    if (remaining.lte(0)) break;
    const width = s.upTo === null ? remaining : Decimal_min(dec(s.upTo).minus(lower), remaining);
    total = total.plus(width.times(s.rate).times(yf));
    remaining = remaining.minus(width);
    if (s.upTo !== null) lower = dec(s.upTo);
  }
  return total;
}

function Decimal_min(a: Dec, b: Dec): Dec {
  return a.lt(b) ? a : b;
}

/** Interest on a constant balance over a year fraction, honouring tiered slabs. */
export function interestOn(regime: RateRegime, date: BizDate, balance: Dec, yf: Dec): { interest: Dec; rate: Dec } {
  if (balance.lte(0) || yf.lte(0)) return { interest: new D(0), rate: rateAt(regime, date, balance) };
  if (regime.kind === "tiered" && regime.mode === "marginal") {
    const interest = tieredInterest(regime.slabs, balance, yf);
    return { interest, rate: interest.div(balance).div(yf) };
  }
  const rate = rateAt(regime, date, balance);
  return { interest: balance.times(rate).times(yf), rate };
}

/** Dates strictly inside (from, to) on which the contractual rate changes. */
export function rateChangeDates(regime: RateRegime, from: BizDate, to: BizDate): BizDate[] {
  const out = new Set<BizDate>();
  const add = (d?: BizDate | null) => {
    if (d && d > from && d < to) out.add(d);
  };
  switch (regime.kind) {
    case "floating":
      regime.resets.forEach((r) => add(r.effectiveFrom));
      break;
    case "step":
      regime.steps.forEach((s) => {
        add(s.from);
        add(s.to ?? undefined);
      });
      break;
    case "custom":
      regime.rows.forEach((r) => add(r.from));
      (regime.benchmarkResets ?? []).forEach((r) => add(r.effectiveFrom));
      break;
    default:
      break;
  }
  return [...out].sort();
}
