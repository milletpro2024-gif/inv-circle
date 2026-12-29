import type { BizDate, BusinessDayConvention, Frequency } from "../dates";

/** Engine rule version. Bump on any change that alters calculated outputs. */
export const RULE_VERSION = "ic-engine-1.0.0";

export type DayCount = "ACT_365F" | "ACT_360" | "ACT_ACT_ISDA" | "30_360_US" | "30E_360" | "30E_360_ISDA";

export const DAY_COUNT_LABELS: Record<DayCount, string> = {
  ACT_365F: "Actual/365 (Fixed)",
  ACT_360: "Actual/360",
  ACT_ACT_ISDA: "Actual/Actual (ISDA)",
  "30_360_US": "30/360 (US Bond Basis)",
  "30E_360": "30E/360 (Eurobond)",
  "30E_360_ISDA": "30E/360 (ISDA)",
};

export type CalculationBasis = "simple" | "flat" | "reducing_balance" | "compound";
export const BASIS_LABELS: Record<CalculationBasis, string> = {
  simple: "Simple interest",
  flat: "Flat rate",
  reducing_balance: "Reducing balance",
  compound: "Compound interest",
};

export type CompoundingFrequency = "none" | "daily" | "monthly" | "quarterly" | "half_yearly" | "annual";

/** Period in which a quoted rate is expressed (e.g. 1% per month). */
export type RatePeriod = "annual" | "half_yearly" | "quarterly" | "monthly" | "weekly" | "daily";

export interface RateReset {
  effectiveFrom: BizDate;
  benchmarkRate: string;
  source?: string;
}

export interface Slab {
  /** Inclusive upper bound of balance for this slab; null = unbounded. */
  upTo: string | null;
  rate: string;
}

export type RateRegime =
  | { kind: "fixed"; rate: string; period?: RatePeriod }
  | {
      kind: "floating";
      benchmark: string;
      spread: string;
      floor?: string | null;
      cap?: string | null;
      resets: RateReset[];
    }
  | { kind: "step"; steps: { from: BizDate; to?: BizDate | null; rate: string }[] }
  | { kind: "tiered"; mode: "marginal" | "whole"; slabs: Slab[] }
  | { kind: "zero" }
  | {
      kind: "custom";
      rows: { from: BizDate; rate?: string | null; benchmarkMultiplier?: string | null; add?: string | null }[];
      benchmarkResets?: RateReset[];
    };

export const REGIME_LABELS: Record<RateRegime["kind"], string> = {
  fixed: "Fixed rate",
  floating: "Floating (benchmark + spread)",
  step: "Step-up / step-down",
  tiered: "Tiered / slab",
  zero: "Zero interest",
  custom: "Custom date-wise schedule",
};

export type InterestPayment = "periodic" | "deferred" | "capitalise";

export type OverdueRule =
  | { kind: "rate"; annualRate: string; graceDays: number }
  | { kind: "charge"; amount: string; graceDays: number };

export interface InterestTerms {
  basis: CalculationBasis;
  dayCount: DayCount;
  regime: RateRegime;
  compounding: CompoundingFrequency;
  accrual: "daily" | "periodic";
  /** periodic = paid with each instalment; deferred = accrued and paid at maturity; capitalise = added to principal each period. */
  interestPayment: InterestPayment;
  /** Discounted / upfront interest: deducted from the gross principal on receipt. */
  upfrontDiscount?: string | null;
  overdue?: OverdueRule | null;
  /**
   * Admin-set interest for specific instalment periods [periodStart, periodEnd), e.g. a
   * negotiated first broken-period amount. Replaces the calculated interest for that period;
   * accruals post the difference on the period end so the ledger matches the schedule.
   */
  periodOverrides?: InterestOverride[] | null;
}

export interface InterestOverride {
  periodStart: BizDate;
  periodEnd: BizDate;
  amount: string;
  reason?: string | null;
}

export type RepaymentPattern =
  | "emi"
  | "equal_principal"
  | "interest_only"
  | "bullet"
  | "balloon"
  | "custom"
  | "lump_sum"
  | "on_demand"
  | "flexible"
  | "revolving";

export const PATTERN_LABELS: Record<RepaymentPattern, string> = {
  emi: "Equal instalments (EMI)",
  equal_principal: "Equal principal",
  interest_only: "Interest-only, principal at maturity",
  bullet: "Bullet (principal at maturity)",
  balloon: "Balloon",
  custom: "Custom principal schedule",
  lump_sum: "Lump sum",
  on_demand: "On demand",
  flexible: "Flexible",
  revolving: "Revolving",
};

export type AllocationComponent = "fees" | "penalty" | "interest" | "principal";

export interface Moratorium {
  months: number;
  type: "principal" | "interest" | "both";
  interestTreatment: "accrue" | "waive" | "capitalise";
}

export interface RepaymentTerms {
  pattern: RepaymentPattern;
  frequency: Frequency;
  firstDueDate?: BizDate | null;
  balloonAmount?: string | null;
  customPrincipal?: { date: BizDate; amount: string }[];
  moratorium?: Moratorium | null;
  businessDay: BusinessDayConvention;
  endOfMonth: boolean;
  holidays?: BizDate[];
  allocationOrder: AllocationComponent[];
  graceDays?: number;
}

export interface Tranche {
  date: BizDate;
  amount: string;
  ref?: string;
}

export interface AgreementTerms {
  currency: string;
  /** Gross contractual principal. */
  principal: string;
  startDate: BizDate;
  maturityDate: BizDate;
  interest: InterestTerms;
  repayment: RepaymentTerms;
  /** Planned tranches. When absent, the full principal is advanced on startDate. */
  tranches?: Tranche[];
  fees?: { name: string; amount: string; dueDate?: BizDate | null }[];
  prepayment?: { allowed: boolean; lockInMonths?: number; penaltyRate?: string | null } | null;
  collateral?: string | null;
  customRules?: string | null;
}

export interface IntervalPart {
  start: BizDate;
  end: BizDate;
  days: number;
  balance: string;
  rate: string;
  yearFraction: string;
  interest: string;
  note?: string;
}

export interface Instalment {
  seq: number;
  periodStart: BizDate;
  periodEnd: BizDate;
  dueDate: BizDate;
  openingPrincipal: string;
  disbursed: string;
  principalDue: string;
  interestDue: string;
  interestAccrued: string;
  interestCapitalised: string;
  feesDue: string;
  totalDue: string;
  closingPrincipal: string;
  rate: string;
  flags: string[];
  parts: IntervalPart[];
}

export interface Schedule {
  ruleVersion: string;
  currency: string;
  instalments: Instalment[];
  totals: {
    principal: string;
    interest: string;
    fees: string;
    total: string;
    capitalised: string;
    netCashAdvanced: string;
    grossPrincipal: string;
  };
  nominalAnnualRate: string;
  effectiveAnnualRate: string;
  emiAmount?: string;
  assumptions: string[];
}
