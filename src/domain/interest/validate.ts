import { z } from "zod";
import { isBizDate } from "../dates";
import { dec, sum, SUPPORTED_CURRENCIES } from "../money";
import type { AgreementTerms } from "./types";

const decimalStr = z.string().regex(/^-?\d+(\.\d+)?$/, "Must be a decimal number");
const positiveDecimal = decimalStr.refine((v) => dec(v).gt(0), "Must be greater than zero");
const nonNegDecimal = decimalStr.refine((v) => dec(v).gte(0), "Must not be negative");
const bizDate = z.string().refine(isBizDate, "Must be a valid date (YYYY-MM-DD)");
const rateStr = decimalStr.refine((v) => dec(v).gte(-0.5) && dec(v).lte(5), "Rate must be a decimal fraction, e.g. 0.12 for 12%");
const frequency = z.enum(["weekly", "monthly", "quarterly", "half_yearly", "annual"]);
const reset = z.object({ effectiveFrom: bizDate, benchmarkRate: rateStr, source: z.string().max(200).optional() });

export const rateRegimeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fixed"), rate: rateStr, period: z.enum(["annual", "half_yearly", "quarterly", "monthly", "weekly", "daily"]).optional() }),
  z.object({
    kind: z.literal("floating"),
    benchmark: z.string().min(1).max(60),
    spread: rateStr,
    floor: rateStr.nullish(),
    cap: rateStr.nullish(),
    resets: z.array(reset).min(1, "Floating rate needs at least one benchmark reset"),
  }),
  z.object({
    kind: z.literal("step"),
    steps: z.array(z.object({ from: bizDate, to: bizDate.nullish(), rate: rateStr })).min(1),
  }),
  z.object({
    kind: z.literal("tiered"),
    mode: z.enum(["marginal", "whole"]),
    slabs: z.array(z.object({ upTo: positiveDecimal.nullable(), rate: rateStr })).min(1),
  }),
  z.object({ kind: z.literal("zero") }),
  z.object({
    kind: z.literal("custom"),
    rows: z
      .array(z.object({ from: bizDate, rate: rateStr.nullish(), benchmarkMultiplier: decimalStr.nullish(), add: rateStr.nullish() }))
      .min(1),
    benchmarkResets: z.array(reset).optional(),
  }),
]);

export const agreementTermsSchema = z.object({
  currency: z.string().refine((c) => SUPPORTED_CURRENCIES.includes(c), "Unsupported currency"),
  principal: positiveDecimal,
  startDate: bizDate,
  maturityDate: bizDate,
  interest: z.object({
    basis: z.enum(["simple", "flat", "reducing_balance", "compound"]),
    dayCount: z.enum(["ACT_365F", "ACT_360", "ACT_ACT_ISDA", "30_360_US", "30E_360", "30E_360_ISDA"]),
    regime: rateRegimeSchema,
    compounding: z.enum(["none", "daily", "monthly", "quarterly", "half_yearly", "annual"]),
    accrual: z.enum(["daily", "periodic"]),
    interestPayment: z.enum(["periodic", "deferred", "capitalise"]),
    upfrontDiscount: nonNegDecimal.nullish(),
    overdue: z
      .discriminatedUnion("kind", [
        z.object({ kind: z.literal("rate"), annualRate: rateStr, graceDays: z.number().int().min(0).max(365) }),
        z.object({ kind: z.literal("charge"), amount: nonNegDecimal, graceDays: z.number().int().min(0).max(365) }),
      ])
      .nullish(),
    periodOverrides: z
      .array(z.object({ periodStart: bizDate, periodEnd: bizDate, amount: nonNegDecimal, reason: z.string().trim().max(300).nullish() }))
      .max(240)
      .nullish(),
  }),
  repayment: z.object({
    pattern: z.enum(["emi", "equal_principal", "interest_only", "bullet", "balloon", "custom", "lump_sum", "on_demand", "flexible", "revolving"]),
    frequency,
    firstDueDate: bizDate.nullish(),
    balloonAmount: nonNegDecimal.nullish(),
    customPrincipal: z.array(z.object({ date: bizDate, amount: positiveDecimal })).optional(),
    moratorium: z
      .object({
        months: z.number().int().min(0).max(120),
        type: z.enum(["principal", "interest", "both"]),
        interestTreatment: z.enum(["accrue", "waive", "capitalise"]),
      })
      .nullish(),
    businessDay: z.enum(["none", "following", "modified_following", "preceding"]),
    endOfMonth: z.boolean(),
    holidays: z.array(bizDate).optional(),
    allocationOrder: z.array(z.enum(["fees", "penalty", "interest", "principal"])).length(4),
    graceDays: z.number().int().min(0).max(365).optional(),
  }),
  tranches: z.array(z.object({ date: bizDate, amount: positiveDecimal, ref: z.string().max(100).optional() })).optional(),
  fees: z.array(z.object({ name: z.string().min(1).max(100), amount: nonNegDecimal, dueDate: bizDate.nullish() })).optional(),
  prepayment: z
    .object({ allowed: z.boolean(), lockInMonths: z.number().int().min(0).max(240).optional(), penaltyRate: rateStr.nullish() })
    .nullish(),
  collateral: z.string().max(2000).nullish(),
  customRules: z.string().max(4000).nullish(),
});

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Structural + compatibility validation. Incompatible combinations are
 * rejected at agreement validation time rather than at calculation time.
 */
export function validateTerms(input: unknown): ValidationResult & { terms?: AgreementTerms } {
  const parsed = agreementTermsSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join(".") || "terms"}: ${i.message}`),
      warnings: [],
    };
  }
  const t = parsed.data as AgreementTerms;
  const errors: string[] = [];
  const warnings: string[] = [];
  const { interest: i, repayment: r } = t;

  if (t.maturityDate <= t.startDate) errors.push("Maturity date must be after the start date.");
  if (r.firstDueDate && (r.firstDueDate <= t.startDate || r.firstDueDate > t.maturityDate))
    errors.push("First due date must fall after the start date and on or before maturity.");

  // Basis vs compounding
  if (i.basis === "compound" && i.compounding === "none") errors.push("Compound interest requires a compounding frequency.");
  if (i.basis !== "compound" && i.compounding !== "none")
    errors.push(`Compounding frequency is only valid with the compound basis (basis is ${i.basis}).`);
  if (i.compounding === "daily" && i.accrual !== "daily") errors.push("Daily compounding requires daily accrual.");

  // Regime vs basis
  if (i.regime.kind === "zero") {
    if (i.basis === "compound") errors.push("Zero-interest agreements cannot compound.");
  }
  if (i.regime.kind === "tiered" && i.basis === "flat") errors.push("Tiered slabs apply to outstanding balances and cannot be combined with flat rate.");
  if (i.regime.kind === "floating" && i.basis === "flat") errors.push("Flat-rate interest is fixed at origination and cannot use a floating rate.");
  if (i.regime.kind === "tiered") {
    const slabs = i.regime.slabs;
    for (let k = 0; k < slabs.length - 1; k++) {
      const a = slabs[k].upTo;
      const b = slabs[k + 1].upTo;
      if (a === null) errors.push("Only the last slab may be unbounded.");
      else if (b !== null && dec(b).lte(a)) errors.push("Slab upper bounds must increase strictly.");
    }
    if (slabs[slabs.length - 1].upTo !== null) errors.push("The last slab must be unbounded (upTo = null).");
  }
  if (i.regime.kind === "step") {
    const sorted = [...i.regime.steps].sort((a, b) => (a.from < b.from ? -1 : 1));
    if (sorted[0].from > t.startDate) errors.push("The first rate step must start on or before the agreement start date.");
    for (let k = 0; k < sorted.length - 1; k++) {
      const to = sorted[k].to;
      if (to && to > sorted[k + 1].from) errors.push("Rate steps must not overlap.");
    }
  }
  if (i.regime.kind === "floating") {
    const first = [...i.regime.resets].sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1))[0];
    if (first.effectiveFrom > t.startDate) errors.push("A benchmark reset must be effective on or before the start date.");
    if (i.regime.floor && i.regime.cap && dec(i.regime.floor).gt(i.regime.cap)) errors.push("Rate floor cannot exceed the cap.");
  }
  if (i.regime.kind === "custom") {
    const first = [...i.regime.rows].sort((a, b) => (a.from < b.from ? -1 : 1))[0];
    if (first.from > t.startDate) errors.push("The custom rate schedule must begin on or before the start date.");
    for (const row of i.regime.rows) {
      const hasRate = row.rate !== undefined && row.rate !== null;
      const hasFormula = row.benchmarkMultiplier !== undefined && row.benchmarkMultiplier !== null;
      if (hasRate === hasFormula) errors.push(`Custom rate row ${row.from} must specify either a rate or a benchmark formula.`);
      if (hasFormula && !(i.regime.benchmarkResets ?? []).length) errors.push("Benchmark formulas need benchmark resets.");
    }
  }

  // Pattern compatibility
  if (r.pattern === "emi" && i.basis === "compound") errors.push("EMI schedules amortise a reducing balance and cannot use the compound basis.");
  if (r.pattern === "emi" && i.interestPayment !== "periodic") errors.push("EMI schedules require interest to be paid periodically.");
  if (r.pattern === "balloon") {
    if (!r.balloonAmount) errors.push("Balloon schedules need a balloon amount.");
    else if (dec(r.balloonAmount).gte(t.principal)) errors.push("Balloon amount must be less than the principal.");
    if (i.basis === "compound" || i.basis === "flat") errors.push("Balloon schedules need simple or reducing-balance interest.");
  }
  if (r.pattern === "custom") {
    if (!r.customPrincipal?.length) errors.push("Custom schedules need at least one principal instalment.");
    else {
      const total = sum(r.customPrincipal.map((c) => c.amount));
      if (!total.eq(t.principal)) errors.push(`Custom principal instalments total ${total.toString()} but principal is ${t.principal}.`);
      if (r.customPrincipal.some((c) => c.date <= t.startDate || c.date > t.maturityDate))
        errors.push("Custom instalment dates must fall after the start date and on or before maturity.");
    }
  }
  if (i.upfrontDiscount && dec(i.upfrontDiscount).gt(0)) {
    if (dec(i.upfrontDiscount).gte(t.principal)) errors.push("Upfront discount must be less than the principal.");
    if (!["bullet", "lump_sum"].includes(r.pattern)) errors.push("Discounted (upfront interest) agreements must use bullet or lump-sum repayment.");
    if (i.regime.kind !== "zero" && i.regime.kind !== "fixed") errors.push("Discounted agreements support only fixed or zero ordinary interest.");
  }
  if (i.interestPayment === "capitalise" && i.basis === "flat") errors.push("Flat-rate interest cannot be capitalised.");
  if (r.moratorium && r.moratorium.months > 0) {
    if (r.pattern === "bullet" && r.moratorium.type === "principal") warnings.push("Principal moratorium has no effect on a bullet schedule.");
  }
  if (t.tranches?.length) {
    const total = sum(t.tranches.map((x) => x.amount));
    if (total.gt(t.principal)) errors.push("Planned tranches exceed the contractual principal.");
    if (t.tranches.some((x) => x.date < t.startDate || x.date >= t.maturityDate)) errors.push("Tranche dates must fall between start and maturity.");
  }
  if (i.periodOverrides?.length) {
    if (i.basis === "compound") errors.push("Interest overrides cannot be combined with compound interest.");
    if (i.interestPayment !== "periodic") errors.push("Interest overrides need interest paid with each instalment.");
    const seen = new Set<string>();
    for (const o of i.periodOverrides) {
      if (o.periodEnd <= o.periodStart) errors.push(`Interest override ${o.periodStart} → ${o.periodEnd}: the period must end after it starts.`);
      if (o.periodStart < t.startDate || o.periodEnd > t.maturityDate) errors.push(`Interest override ${o.periodStart} → ${o.periodEnd} falls outside the agreement term.`);
      if (seen.has(o.periodEnd)) errors.push(`More than one interest override for the period ending ${o.periodEnd}.`);
      seen.add(o.periodEnd);
    }
  }
  if (new Set(r.allocationOrder).size !== 4) errors.push("Allocation order must list fees, penalty, interest and principal exactly once.");
  if (i.dayCount === "ACT_360") warnings.push("Actual/360 yields a higher effective rate than the quoted nominal rate.");

  return { ok: errors.length === 0, errors, warnings, terms: errors.length === 0 ? t : undefined };
}
