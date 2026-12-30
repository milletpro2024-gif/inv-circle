import { describe, expect, it } from "vitest";
import {
  accrueActual,
  effectiveAnnualRate,
  generateSchedule,
  overdueCharge,
  validateTerms,
  yearFraction,
  amortiseDiscount,
  type AgreementTerms,
} from "@/domain/interest";
import { dec, formatMoney, sum } from "@/domain/money";
import { addMonths, adjustBusinessDay } from "@/domain/dates";

type Over = Omit<Partial<AgreementTerms>, "interest" | "repayment"> & { interest?: Partial<AgreementTerms["interest"]>; repayment?: Partial<AgreementTerms["repayment"]> };
function terms(over: Over = {}): AgreementTerms {
  const base: AgreementTerms = {
    currency: "INR",
    principal: "100000",
    startDate: "2027-01-01",
    maturityDate: "2028-01-01",
    interest: {
      basis: "simple",
      dayCount: "ACT_365F",
      regime: { kind: "fixed", rate: "0.12" },
      compounding: "none",
      accrual: "daily",
      interestPayment: "periodic",
    },
    repayment: {
      pattern: "bullet",
      frequency: "annual",
      businessDay: "none",
      endOfMonth: false,
      allocationOrder: ["fees", "penalty", "interest", "principal"],
    },
  };
  return {
    ...base,
    ...over,
    interest: { ...base.interest, ...(over.interest ?? {}) },
    repayment: { ...base.repayment, ...(over.repayment ?? {}) },
  } as AgreementTerms;
}

describe("reference acceptance fixtures", () => {
  it("INR 1,00,000 at 12% simple for 1 year = INR 12,000", () => {
    const s = generateSchedule(terms());
    expect(s.totals.interest).toBe("12000.00");
    expect(s.instalments).toHaveLength(1);
    expect(s.instalments[0].principalDue).toBe("100000.00");
  });

  it("monthly compounding for 12 months = INR 12,682.50", () => {
    const s = generateSchedule(
      terms({
        interest: { basis: "compound", compounding: "monthly", dayCount: "30_360_US", interestPayment: "deferred" },
        repayment: { pattern: "bullet", frequency: "annual" },
      }),
    );
    expect(s.totals.interest).toBe("12682.50");
    expect(s.effectiveAnnualRate.startsWith("0.126825")).toBe(true);
  });

  it("12 monthly EMI ≈ INR 8,884.88 with final rounding adjustment", () => {
    const s = generateSchedule(
      terms({ interest: { basis: "reducing_balance", dayCount: "30_360_US" }, repayment: { pattern: "emi", frequency: "monthly" } }),
    );
    expect(s.instalments).toHaveLength(12);
    for (const i of s.instalments.slice(0, 11)) expect(i.totalDue).toBe("8884.88");
    const last = s.instalments[11];
    expect(Math.abs(Number(last.totalDue) - 8884.88)).toBeLessThan(0.1);
    expect(last.closingPrincipal).toBe("0.00");
    expect(s.totals.principal).toBe("100000.00");
    expect(s.emiAmount).toBe("8884.88");
  });
});

describe("day count conventions", () => {
  it("ACT/365F across a leap year", () => {
    expect(yearFraction("2028-01-01", "2029-01-01", "ACT_365F").toFixed(6)).toBe("1.002740");
  });
  it("ACT/ACT ISDA splits by calendar year", () => {
    expect(yearFraction("2028-01-01", "2029-01-01", "ACT_ACT_ISDA").toString()).toBe("1");
    const f = yearFraction("2027-07-01", "2028-07-01", "ACT_ACT_ISDA");
    // 184/365 + 182/366
    expect(f.toFixed(8)).toBe(dec(184).div(365).plus(dec(182).div(366)).toFixed(8));
  });
  it("ACT/360", () => {
    expect(yearFraction("2027-01-01", "2028-01-01", "ACT_360").toFixed(6)).toBe("1.013889");
  });
  it("30/360 variants handle 31st and February", () => {
    expect(yearFraction("2027-01-31", "2027-03-31", "30_360_US").times(360).toNumber()).toBe(60);
    expect(yearFraction("2027-01-30", "2027-03-31", "30E_360").times(360).toNumber()).toBe(60);
    expect(yearFraction("2027-02-28", "2027-03-31", "30E_360_ISDA").times(360).toNumber()).toBe(30);
  });
  it("simple interest on a leap year differs by convention", () => {
    const act365 = generateSchedule(terms({ startDate: "2028-01-01", maturityDate: "2029-01-01" }));
    const actact = generateSchedule(terms({ startDate: "2028-01-01", maturityDate: "2029-01-01", interest: { dayCount: "ACT_ACT_ISDA" } }));
    expect(act365.totals.interest).toBe("12032.88");
    expect(actact.totals.interest).toBe("12000.00");
  });
});

describe("calculation bases and regimes", () => {
  it("flat rate charges on original principal even as it amortises", () => {
    const s = generateSchedule(
      terms({ interest: { basis: "flat", dayCount: "30_360_US" }, repayment: { pattern: "emi", frequency: "monthly" } }),
    );
    expect(s.totals.interest).toBe("12000.00");
    for (const i of s.instalments) expect(i.interestDue).toBe("1000.00");
  });

  it("reducing balance with equal principal declines interest each period", () => {
    const s = generateSchedule(
      terms({ interest: { basis: "reducing_balance", dayCount: "30_360_US" }, repayment: { pattern: "equal_principal", frequency: "quarterly" } }),
    );
    expect(s.instalments).toHaveLength(4);
    expect(s.instalments.map((i) => i.interestDue)).toEqual(["3000.00", "2250.00", "1500.00", "750.00"]);
  });

  it("floating rate applies benchmark + spread with floor and cap from reset dates", () => {
    const s = generateSchedule(
      terms({
        interest: {
          basis: "reducing_balance",
          dayCount: "30_360_US",
          regime: {
            kind: "floating",
            benchmark: "REPO",
            spread: "0.04",
            floor: "0.09",
            cap: "0.13",
            resets: [
              { effectiveFrom: "2027-01-01", benchmarkRate: "0.065" },
              { effectiveFrom: "2027-07-01", benchmarkRate: "0.10" },
            ],
          },
        },
        repayment: { pattern: "interest_only", frequency: "quarterly" },
      }),
    );
    // 10.5% for H1, capped at 13% for H2
    expect(s.instalments.map((i) => i.interestDue)).toEqual(["2625.00", "2625.00", "3250.00", "3250.00"]);
  });

  it("floating + reducing + daily accrual + monthly EMI recalculates the instalment on reset", () => {
    const s = generateSchedule(
      terms({
        interest: {
          basis: "reducing_balance",
          dayCount: "30_360_US",
          accrual: "daily",
          regime: { kind: "floating", benchmark: "MCLR", spread: "0.02", resets: [{ effectiveFrom: "2027-01-01", benchmarkRate: "0.10" }, { effectiveFrom: "2027-07-01", benchmarkRate: "0.11" }] },
        },
        repayment: { pattern: "emi", frequency: "monthly" },
      }),
    );
    expect(s.instalments[6].flags).toContain("instalment_recalculated");
    expect(s.instalments[11].closingPrincipal).toBe("0.00");
  });

  it("step-up rates change on the scheduled dates", () => {
    const s = generateSchedule(
      terms({
        interest: { dayCount: "30_360_US", regime: { kind: "step", steps: [{ from: "2027-01-01", to: "2027-07-01", rate: "0.10" }, { from: "2027-07-01", rate: "0.14" }] } },
        repayment: { pattern: "interest_only", frequency: "half_yearly" },
      }),
    );
    expect(s.instalments.map((i) => i.interestDue)).toEqual(["5000.00", "7000.00"]);
  });

  it("tiered marginal vs whole-balance slabs", () => {
    const slabs = [
      { upTo: "50000", rate: "0.10" },
      { upTo: null, rate: "0.14" },
    ];
    const marginal = generateSchedule(terms({ interest: { regime: { kind: "tiered", mode: "marginal", slabs } } }));
    const whole = generateSchedule(terms({ interest: { regime: { kind: "tiered", mode: "whole", slabs } } }));
    expect(marginal.totals.interest).toBe("12000.00"); // 5000 + 7000
    expect(whole.totals.interest).toBe("14000.00");
  });

  it("tiered boundary is inclusive of the upper bound", () => {
    const whole = generateSchedule(
      terms({ principal: "50000", interest: { regime: { kind: "tiered", mode: "whole", slabs: [{ upTo: "50000", rate: "0.10" }, { upTo: null, rate: "0.14" }] } } }),
    );
    expect(whole.totals.interest).toBe("5000.00");
  });

  it("zero interest produces no ordinary interest", () => {
    const s = generateSchedule(terms({ interest: { regime: { kind: "zero" } } }));
    expect(s.totals.interest).toBe("0.00");
  });

  it("discounted upfront discloses net cash and gross principal", () => {
    const s = generateSchedule(terms({ interest: { regime: { kind: "zero" }, upfrontDiscount: "10000" } }));
    expect(s.totals.netCashAdvanced).toBe("90000.00");
    expect(s.totals.grossPrincipal).toBe("100000.00");
    expect(dec(s.effectiveAnnualRate).toFixed(4)).toBe("0.1111");
    expect(amortiseDiscount(terms({ interest: { regime: { kind: "zero" }, upfrontDiscount: "10000" } }), "2027-01-01", "2028-01-01").toFixed(2)).toBe("10000.00");
  });

  it("deferred interest accrues until maturity", () => {
    const s = generateSchedule(terms({ interest: { interestPayment: "deferred", dayCount: "30_360_US" }, repayment: { pattern: "bullet", frequency: "quarterly" } }));
    expect(s.instalments.slice(0, 3).every((i) => i.interestDue === "0.00")).toBe(true);
    expect(s.instalments[3].interestDue).toBe("12000.00");
  });

  it("custom date-wise rates with benchmark formula", () => {
    const s = generateSchedule(
      terms({
        interest: {
          dayCount: "30_360_US",
          regime: {
            kind: "custom",
            rows: [
              { from: "2027-01-01", rate: "0.10" },
              { from: "2027-07-01", benchmarkMultiplier: "1", add: "0.05" },
            ],
            benchmarkResets: [{ effectiveFrom: "2027-01-01", benchmarkRate: "0.07" }],
          },
        },
        repayment: { pattern: "interest_only", frequency: "half_yearly" },
      }),
    );
    expect(s.instalments.map((i) => i.interestDue)).toEqual(["5000.00", "6000.00"]);
  });

  it("nominal vs effective annual rate", () => {
    expect(effectiveAnnualRate("0.12", "quarterly").toFixed(6)).toBe("0.125509");
    expect(effectiveAnnualRate("0.12", "none").toFixed(2)).toBe("0.12");
  });
});

describe("repayment patterns and date rules", () => {
  it("balloon leaves the balloon amount for the final instalment", () => {
    const s = generateSchedule(
      terms({ interest: { basis: "reducing_balance", dayCount: "30_360_US" }, repayment: { pattern: "balloon", frequency: "monthly", balloonAmount: "40000" } }),
    );
    const first = Number(s.instalments[0].totalDue);
    expect(Number(s.instalments[11].totalDue) - first).toBeGreaterThan(39990);
    expect(Number(s.instalments[11].totalDue) - first).toBeLessThan(40010);
    expect(s.instalments[11].closingPrincipal).toBe("0.00");
  });

  it("custom principal schedule", () => {
    const s = generateSchedule(
      terms({
        repayment: { pattern: "custom", frequency: "monthly", customPrincipal: [{ date: "2027-04-01", amount: "30000" }, { date: "2028-01-01", amount: "70000" }] },
      }),
    );
    expect(s.instalments.map((i) => i.principalDue)).toEqual(["30000.00", "70000.00"]);
  });

  it("principal moratorium with accrued interest paid after", () => {
    const s = generateSchedule(
      terms({
        interest: { basis: "reducing_balance", dayCount: "30_360_US" },
        repayment: { pattern: "equal_principal", frequency: "monthly", moratorium: { months: 3, type: "both", interestTreatment: "accrue" } },
      }),
    );
    expect(s.instalments.slice(0, 3).every((i) => i.principalDue === "0.00" && i.interestDue === "0.00")).toBe(true);
    expect(s.instalments[3].interestDue).toBe("4000.00"); // 3 months carried + month 4
    expect(s.totals.principal).toBe("100000.00");
  });

  it("moratorium interest can be waived or capitalised", () => {
    const mk = (t: "waive" | "capitalise") =>
      generateSchedule(
        terms({
          interest: { basis: "reducing_balance", dayCount: "30_360_US" },
          repayment: { pattern: "equal_principal", frequency: "monthly", moratorium: { months: 2, type: "both", interestTreatment: t } },
        }),
      );
    const waived = mk("waive");
    const cap = mk("capitalise");
    expect(waived.instalments[0].parts[0].note).toContain("waived");
    expect(cap.totals.capitalised).toBe("2000.00");
    expect(cap.totals.principal).toBe("102000.00");
  });

  it("multi-tranche disbursements accrue from each tranche date", () => {
    const s = generateSchedule(
      terms({
        interest: { dayCount: "30_360_US" },
        tranches: [
          { date: "2027-01-01", amount: "60000" },
          { date: "2027-07-01", amount: "40000" },
        ],
        repayment: { pattern: "interest_only", frequency: "half_yearly" },
      }),
    );
    expect(s.instalments.map((i) => i.interestDue)).toEqual(["3600.00", "6000.00"]);
  });

  it("end-of-month roll and business-day adjustment", () => {
    expect(addMonths("2027-01-31", 1, true)).toBe("2027-02-28");
    expect(addMonths("2027-02-28", 1, true)).toBe("2027-03-31");
    expect(adjustBusinessDay("2027-05-01", "following")).toBe("2027-05-03"); // Saturday -> Monday
    expect(adjustBusinessDay("2027-07-31", "modified_following")).toBe("2027-07-30"); // Sat, month end -> Fri
    const s = generateSchedule(
      terms({ startDate: "2027-01-31", maturityDate: "2027-07-31", repayment: { pattern: "interest_only", frequency: "monthly", endOfMonth: true, businessDay: "following", holidays: ["2027-03-31"] } }),
    );
    expect(s.instalments.map((i) => i.periodEnd)).toEqual(["2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31", "2027-06-30", "2027-07-31"]);
    expect(s.instalments[1].dueDate).toBe("2027-04-01");
    expect(s.instalments[5].dueDate).toBe("2027-08-02");
  });

  it("schedules always fully repay principal and sum consistently", () => {
    for (const pattern of ["emi", "equal_principal", "interest_only", "bullet"] as const) {
      for (const freq of ["monthly", "quarterly", "half_yearly", "annual"] as const) {
        const s = generateSchedule(
          terms({ principal: "1234567.89", maturityDate: "2030-01-01", interest: { basis: "reducing_balance" }, repayment: { pattern, frequency: freq } }),
        );
        expect(s.totals.principal).toBe("1234567.89");
        expect(s.instalments[s.instalments.length - 1].closingPrincipal).toBe("0.00");
        expect(sum(s.instalments.map((i) => i.totalDue)).toFixed(2)).toBe(s.totals.total);
      }
    }
  });

  it("is deterministic", () => {
    const t = terms({ interest: { basis: "reducing_balance" }, repayment: { pattern: "emi", frequency: "monthly" } });
    expect(JSON.stringify(generateSchedule(t))).toBe(JSON.stringify(generateSchedule(t)));
  });
});

describe("actual accruals", () => {
  const t = terms({ interest: { basis: "reducing_balance" } });

  it("splits intervals at repayments and early/partial payments", () => {
    const r = accrueActual(
      t,
      [
        { date: "2027-01-01", kind: "disbursement", delta: "100000" },
        { date: "2027-07-02", kind: "repayment", delta: "-50000" },
      ],
      "2027-01-01",
      "2028-01-01",
    );
    expect(r.parts).toHaveLength(2);
    // 182 days on 1L + 183 days on 50k at 12% ACT/365
    const expected = dec(100000).times(0.12).times(182).div(365).plus(dec(50000).times(0.12).times(183).div(365));
    expect(r.postingAmount).toBe(expected.toFixed(2));
  });

  it("accruals over consecutive periods add up to the whole (no gaps, no duplicates)", () => {
    const ev = [{ date: "2027-01-01", kind: "disbursement" as const, delta: "100000" }];
    const whole = dec(accrueActual(t, ev, "2027-01-01", "2028-01-01").amount);
    let parts = dec(0);
    let from = "2027-01-01";
    for (let m = 1; m <= 12; m++) {
      const to = addMonths("2027-01-01", m);
      parts = parts.plus(accrueActual(t, ev, from, to).amount);
      from = to;
    }
    expect(parts.toFixed(8)).toBe(whole.toFixed(8));
  });

  it("flat basis accrues on original principal despite repayments", () => {
    const flat = terms({ interest: { basis: "flat" } });
    const r = accrueActual(flat, [
      { date: "2027-01-01", kind: "disbursement", delta: "100000" },
      { date: "2027-07-02", kind: "repayment", delta: "-50000" },
    ], "2027-01-01", "2028-01-01");
    expect(r.postingAmount).toBe("12000.00");
  });

  it("overdue/default interest starts after grace", () => {
    const rule = { kind: "rate" as const, annualRate: "0.24", graceDays: 5 };
    expect(overdueCharge(rule, "10000", "2027-03-01", "2027-03-04", "ACT_365F").amount.toString()).toBe("0");
    const c = overdueCharge(rule, "10000", "2027-03-01", "2027-04-05", "ACT_365F");
    expect(c.days).toBe(30);
    expect(c.amount.toFixed(2)).toBe("197.26");
  });
});

describe("validation rejects incompatible combinations", () => {
  const bad = (over: Parameters<typeof terms>[0]) => validateTerms(terms(over));
  it("compound + EMI", () => expect(bad({ interest: { basis: "compound", compounding: "monthly" }, repayment: { pattern: "emi" } }).ok).toBe(false));
  it("compounding without compound basis", () => expect(bad({ interest: { compounding: "monthly" } }).ok).toBe(false));
  it("flat + floating", () =>
    expect(bad({ interest: { basis: "flat", regime: { kind: "floating", benchmark: "X", spread: "0.01", resets: [{ effectiveFrom: "2027-01-01", benchmarkRate: "0.1" }] } } }).ok).toBe(false));
  it("zero + compound", () => expect(bad({ interest: { basis: "compound", compounding: "monthly", regime: { kind: "zero" } } }).ok).toBe(false));
  it("custom principal not summing to principal", () =>
    expect(bad({ repayment: { pattern: "custom", customPrincipal: [{ date: "2027-06-01", amount: "1000" }] } }).ok).toBe(false));
  it("maturity before start", () => expect(bad({ maturityDate: "2026-01-01" }).ok).toBe(false));
  it("rates as percentages are rejected", () => expect(bad({ interest: { regime: { kind: "fixed", rate: "12" } } }).ok).toBe(false));
  it("valid terms pass", () => expect(validateTerms(terms()).ok).toBe(true));
});

describe("formatting", () => {
  it("uses Indian grouping for INR", () => {
    expect(formatMoney("1234567.5", "INR")).toBe("₹12,34,567.50");
    expect(formatMoney("100000", "INR", { compact: true })).toBe("₹1 L");
    expect(formatMoney("1234567.5", "USD")).toBe("$1,234,567.50");
  });
});

describe("admin interest overrides", () => {
  const base = {
    currency: "INR", principal: "999999", startDate: "2026-12-15", maturityDate: "2027-12-15",
    interest: { basis: "simple", dayCount: "30_360_US", regime: { kind: "fixed", rate: "0.0399", period: "monthly" }, compounding: "none", accrual: "periodic", interestPayment: "periodic" },
    repayment: { pattern: "interest_only", frequency: "monthly", firstDueDate: "2027-01-03", businessDay: "none", endOfMonth: false, allocationOrder: ["fees", "penalty", "interest", "principal"], graceDays: 2 },
  } as unknown as AgreementTerms;
  const withOverride = { ...base, interest: { ...base.interest, periodOverrides: [{ periodStart: "2026-12-15", periodEnd: "2027-01-03", amount: "39899.96", reason: "Full first month" }] } } as AgreementTerms;
  const events = [{ date: "2026-12-15", kind: "disbursement" as const, delta: "999999" }];

  it("calculates the broken first period without an override", () => {
    expect(generateSchedule(base).instalments[0].interestDue).toBe("23939.98");
  });

  it("replaces only that instalment's interest", () => {
    expect(validateTerms(withOverride).ok).toBe(true);
    const s = generateSchedule(withOverride);
    expect(s.instalments[0].interestDue).toBe("39899.96");
    expect(s.instalments[0].flags).toContain("interest_overridden");
    expect(s.instalments[1].interestDue).toBe("39899.96");
    // total rises by the override difference, give or take the first period's rounding residue
    expect(dec(s.totals.interest).minus("478799.52").minus("15959.98").abs().lte("0.01")).toBe(true);
  });

  it("accrues the overridden amount so the ledger matches the schedule", () => {
    const first = accrueActual(withOverride, events, "2026-12-15", "2027-01-03");
    expect(first.postingAmount).toBe("39899.96");
    // split across month-end chunks: the adjustment lands once, in the chunk containing the period end
    const a = accrueActual(withOverride, events, "2026-12-15", "2027-01-01");
    const b = accrueActual(withOverride, events, "2027-01-01", "2027-02-01");
    expect(dec(a.amount).plus(accrueActual(withOverride, events, "2027-01-01", "2027-01-03").amount).toFixed(2)).toBe("39899.96");
    expect(dec(b.amount).minus(accrueActual(base, events, "2027-01-01", "2027-01-03").amount).minus(accrueActual(base, events, "2027-01-03", "2027-02-01").amount).toFixed(2)).toBe("15959.98");
  });

  it("sets the same monthly amount for every instalment", () => {
    const plain = generateSchedule(base);
    const all = { ...base, interest: { ...base.interest, periodOverrides: plain.instalments.map((i) => ({ periodStart: i.periodStart, periodEnd: i.periodEnd, amount: "40000" })) } } as AgreementTerms;
    expect(validateTerms(all).ok).toBe(true);
    const s = generateSchedule(all);
    expect(s.instalments.every((i) => i.interestDue === "40000.00")).toBe(true);
    expect(s.instalments.at(-1)!.totalDue).toBe("1039999.00"); // principal + set interest at maturity
    expect(s.totals.interest).toBe((40000 * s.instalments.length).toFixed(2));
    expect(accrueActual(all, events, "2026-12-15", "2027-12-15").postingAmount).toBe(s.totals.interest);
  });

  it("can lower the amount (negative adjustment) and rejects bad periods", () => {
    const lower = { ...base, interest: { ...base.interest, periodOverrides: [{ periodStart: "2026-12-15", periodEnd: "2027-01-03", amount: "20000" }] } } as AgreementTerms;
    expect(generateSchedule(lower).instalments[0].interestDue).toBe("20000.00");
    expect(accrueActual(lower, events, "2026-12-15", "2027-01-03").postingAmount).toBe("20000.00");
    const bad = { ...base, interest: { ...base.interest, periodOverrides: [{ periodStart: "2027-01-03", periodEnd: "2027-01-03", amount: "1" }] } };
    expect(validateTerms(bad).ok).toBe(false);
  });
});
