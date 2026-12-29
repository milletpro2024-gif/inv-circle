import { D, type Dec } from "../money";
import { type BizDate, daysBetween, daysInMonth, daysInYear, make, parts } from "../dates";
import type { DayCount } from "./types";

/**
 * Contractual day-count fraction for the half-open interval [start, end).
 * The start date accrues; the end date does not.
 */
export function yearFraction(start: BizDate, end: BizDate, dc: DayCount, maturity?: BizDate): Dec {
  if (end <= start) return new D(0);
  switch (dc) {
    case "ACT_365F":
      return new D(daysBetween(start, end)).div(365);
    case "ACT_360":
      return new D(daysBetween(start, end)).div(360);
    case "ACT_ACT_ISDA": {
      const [y1] = parts(start);
      const [y2] = parts(end);
      if (y1 === y2) return new D(daysBetween(start, end)).div(daysInYear(y1));
      let frac = new D(daysBetween(start, make(y1 + 1, 1, 1))).div(daysInYear(y1));
      for (let y = y1 + 1; y < y2; y++) frac = frac.plus(1);
      frac = frac.plus(new D(daysBetween(make(y2, 1, 1), end)).div(daysInYear(y2)));
      return frac;
    }
    case "30_360_US":
    case "30E_360":
    case "30E_360_ISDA":
      return new D(days360(start, end, dc, maturity)).div(360);
  }
}

export function days360(start: BizDate, end: BizDate, dc: "30_360_US" | "30E_360" | "30E_360_ISDA", maturity?: BizDate): number {
  const [y1, m1, d1o] = parts(start);
  const [y2, m2, d2o] = parts(end);
  let d1 = d1o;
  let d2 = d2o;
  if (dc === "30_360_US") {
    if (d1 === 31) d1 = 30;
    if (d2 === 31 && d1 >= 30) d2 = 30;
  } else if (dc === "30E_360") {
    if (d1 === 31) d1 = 30;
    if (d2 === 31) d2 = 30;
  } else {
    if (d1 === daysInMonth(y1, m1)) d1 = 30;
    const isMaturityFeb = maturity === end && m2 === 2;
    if (d2 === daysInMonth(y2, m2) && !isMaturityFeb) d2 = 30;
  }
  return 360 * (y2 - y1) + 30 * (m2 - m1) + (d2 - d1);
}

/** Days counted for display: actual days, or 30/360 days for 30-day conventions. */
export function dayCountDays(start: BizDate, end: BizDate, dc: DayCount): number {
  if (dc === "30_360_US" || dc === "30E_360" || dc === "30E_360_ISDA") return days360(start, end, dc);
  return daysBetween(start, end);
}
