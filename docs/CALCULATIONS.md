# Interest engine & calculation specification

Rule version: **`ic-engine-1.0.0`** (stored on every agreement version, schedule run and accrual run; bump it for any change that alters outputs).
Code: `src/domain/interest/` (pure, no I/O). Tests: `tests/interest-engine.test.ts`, `tests/units.test.ts`.

## Principles

- **Decimal arithmetic end-to-end.** `decimal.js` at 40 significant digits; amounts and rates travel as decimal strings; PostgreSQL `NUMERIC` storage. JavaScript floats are used only to draw charts.
- **Explicit rounding.** Half-up to the currency minor unit (INR 2 dp) only when an amount becomes due or is posted. Working accruals keep 10 dp (`accruals.precise_amount`).
- **Interval convention.** Interest accrues on the half-open interval `[start, end)`: the disbursement day accrues; the repayment day does not.
- **Interval splitting.** Each period is split at every disbursement, principal repayment/capitalisation, rate reset/step, compounding date and moratorium end. `interest = eligible balance × annual rate × day-count fraction` on each sub-interval.
- **Rates** are stored as decimal fractions (`0.12` = 12%) with an explicit quoted period; non-annual quotes are annualised by simple multiplication (nominal). Effective annual rate = `(1 + r/m)^m − 1` for compounding frequency `m`; for discounted loans the implied simple yield on net cash is shown.
- **Projected vs actual.** Schedules are contractual projections (`schedule_instalments`); actual interest comes from ledger accruals driven by *posted* principal events. Both are reproducible from stored inputs.

## Separated dimensions

| Dimension | Options |
|---|---|
| Calculation basis | simple, flat (on original disbursed principal), reducing balance, compound (capitalise only on contractual compounding dates) |
| Rate regime | fixed; floating (benchmark + spread, effective-date resets, floor/cap, source history); step-up/down (dated steps); tiered (marginal or whole-balance, **inclusive** upper bounds); zero; custom (dated rates or `benchmark × multiplier + add` — no user formula code is ever executed) |
| Day count | Actual/365F, Actual/360, Actual/Actual (ISDA), 30/360 US, 30E/360, 30E/360 ISDA |
| Accrual | daily or periodic posting granularity (calculation is always day-precise) |
| Interest payment | periodic, deferred to maturity, capitalised each period |
| Repayment pattern | EMI, equal principal, interest-only, bullet, balloon, custom principal dates, lump sum, on-demand, flexible, revolving |
| Frequency | weekly, monthly, quarterly, half-yearly, annual |
| Date rules | first due date, end-of-month roll, business-day convention (following / modified following / preceding) with weekend + holiday calendar; accrual periods use unadjusted dates, payment due dates are adjusted |
| Moratorium | principal / interest / both for N months; interest accrues-and-paid-after, waived, or capitalised at moratorium end |
| Other | multi-tranche disbursements, upfront discount, fees with due dates, default interest (rate or fixed charge after grace days), prepayment terms, allocation order |

### Compatibility rules (rejected at validation)
compound basis without compounding (or compounding without compound basis); daily compounding without daily accrual; zero-interest + compound; tiered or floating with flat basis; EMI with compound basis or non-periodic interest; balloon with compound/flat or balloon ≥ principal; custom principal not summing to principal or outside the term; upfront discount ≥ principal or with non-bullet repayment or non-fixed/zero regime; capitalised flat interest; tranches exceeding principal or outside term; floating/step/custom schedules starting after the start date; overlapping steps; non-increasing slab bounds; rates entered as percentages (e.g. `12` instead of `0.12`).

Composability example verified by test: floating + reducing balance + daily accrual + monthly EMI (instalment is recalculated on each reset).

## Schedules

EMI: `A = (P − B·(1+r)^−n) · r / (1 − (1+r)^−n)` with periodic rate `r = annual/periods-per-year`, `B` = balloon (0 for EMI), recomputed when the rate changes or a tranche arrives; each period's principal = instalment − interest due; the final instalment clears the remaining balance (rounding adjustment). Flat-rate EMI = equal principal + constant flat interest. Rounding residue of interest carries forward so totals equal the rounded sum of precise interest.

Amendments create a new version effective from a date: instalments due on/before the date are preserved (marked *prior version*), later ones are superseded and regenerated from the posted principal balance — posted history is never rewritten.

## Actual accruals (ledger)

For each live agreement the daily job posts, per chunk `[last_accrual_date, business_date)` (split at month ends, compounding dates and moratorium end):

```
posting = round(Σ precise accruals so far + precise accrual of this chunk) − Σ amounts already posted
```

This makes postings idempotent (unique `accrual_key` / `posting_key`), restartable after outages, and exactly equal to the rounded cumulative contractual interest. A backdated repayment, reversal, adjustment or capitalisation triggers a **true-up**: cumulative interest to the last accrual date is recomputed with the corrected events and the difference is posted as an adjustment accrual. Versions are applied per date slice, so a rate revision effective mid-period is honoured.

Contractual compounding posts `Dr 2100 / Cr 2000` for the interest payable on each compounding date. Upfront discount amortises straight-line (`Dr 5050 / Cr 1200`). Default interest accrues daily on unpaid overdue instalment amounts after the grace period (`Dr 5100 / Cr 2150`).

## Payment allocation

Component-first in the agreement's order (default fees → penalty → interest → principal), oldest due instalment first. Excess is applied per instruction: next instalments (advance), principal prepayment from the last instalment backwards (reduces tenure), or recorded as an overpayment recoverable. Cash and tax withheld are recorded separately; TDS cannot exceed the interest + penalty being settled.

## Reference acceptance fixtures (automated)

| Case | Expected | Result |
|---|---|---|
| INR 1,00,000 · 12% p.a. · 1 year simple (ACT/365) | INR 12,000.00 | ✅ |
| Same · monthly compounding · 12 months (30/360) | INR 12,682.50 | ✅ |
| INR 1,00,000 · 12% p.a. · 12 monthly EMIs (30/360) | INR 8,884.88 per instalment, final rounding adjustment | ✅ |

Additional fixtures cover every day count (incl. leap years), each basis and regime, floating floors/caps, step changes, marginal vs whole slabs and the inclusive boundary, zero and discounted loans, deferred interest, balloon, custom schedules, moratorium (accrue / waive / capitalise), multi-tranche, EOM and business-day rules, determinism, overdue charges, partial/early repayments and accrual partition invariance (no gaps, no duplicates), plus 150 randomised schedules checking that principal is repaid exactly and totals reconcile.
