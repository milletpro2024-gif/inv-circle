/**
 * Decimal money helpers. Authoritative amounts never pass through JS floats:
 * values travel as decimal strings and are computed with decimal.js at
 * 40 significant digits, then explicitly rounded to the currency minor unit
 * at posting time.
 */
import Decimal from "decimal.js";

export const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP, toExpNeg: -30, toExpPos: 40 });
export type Dec = Decimal;
export type DecInput = string | number | Decimal;

export interface CurrencyInfo {
  code: string;
  minor: number;
  symbol: string;
  locale: string;
  grouping: "indian" | "western";
}

export const CURRENCIES: Record<string, CurrencyInfo> = {
  INR: { code: "INR", minor: 2, symbol: "₹", locale: "en-IN", grouping: "indian" },
  USD: { code: "USD", minor: 2, symbol: "$", locale: "en-US", grouping: "western" },
  EUR: { code: "EUR", minor: 2, symbol: "€", locale: "en-IE", grouping: "western" },
  GBP: { code: "GBP", minor: 2, symbol: "£", locale: "en-GB", grouping: "western" },
  AED: { code: "AED", minor: 2, symbol: "AED ", locale: "en-AE", grouping: "western" },
  SGD: { code: "SGD", minor: 2, symbol: "S$", locale: "en-SG", grouping: "western" },
  JPY: { code: "JPY", minor: 0, symbol: "¥", locale: "ja-JP", grouping: "western" },
};

export const SUPPORTED_CURRENCIES = Object.keys(CURRENCIES);

export function currencyInfo(code: string): CurrencyInfo {
  const c = CURRENCIES[code];
  if (!c) throw new Error(`Unsupported currency ${code}`);
  return c;
}

export function dec(v: DecInput | null | undefined): Dec {
  if (v === null || v === undefined || v === "") return new D(0);
  return new D(v as Decimal.Value);
}

export const ZERO = new D(0);

/** Round to the currency's minor unit (half-up). */
export function roundMoney(v: DecInput, currency = "INR"): Dec {
  return dec(v).toDecimalPlaces(currencyInfo(currency).minor, Decimal.ROUND_HALF_UP);
}

/** Fixed-point decimal string at the currency's minor unit, e.g. "12682.50". */
export function moneyStr(v: DecInput, currency = "INR"): string {
  return roundMoney(v, currency).toFixed(currencyInfo(currency).minor);
}

/** Higher-precision internal string (6 dp) for accrual working values. */
export function preciseStr(v: DecInput, dp = 6): string {
  return dec(v).toFixed(dp);
}

export function sum(values: DecInput[]): Dec {
  return values.reduce<Dec>((acc, v) => acc.plus(dec(v)), new D(0));
}

export function maxDec(a: DecInput, b: DecInput): Dec {
  return Decimal.max(dec(a), dec(b)) as Dec;
}
export function minDec(a: DecInput, b: DecInput): Dec {
  return Decimal.min(dec(a), dec(b)) as Dec;
}

function groupIndian(intPart: string): string {
  if (intPart.length <= 3) return intPart;
  const last3 = intPart.slice(-3);
  let rest = intPart.slice(0, -3);
  const groups: string[] = [];
  while (rest.length > 2) {
    groups.unshift(rest.slice(-2));
    rest = rest.slice(0, -2);
  }
  if (rest) groups.unshift(rest);
  return `${groups.join(",")},${last3}`;
}

function groupWestern(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Format a decimal string for display with grouping. Never uses floats. */
export function formatMoney(
  v: DecInput | null | undefined,
  currency = "INR",
  opts: { symbol?: boolean; compact?: boolean; dp?: number } = {},
): string {
  const info = CURRENCIES[currency] ?? CURRENCIES.INR;
  const showSymbol = opts.symbol ?? true;
  const value = dec(v);
  const neg = value.isNegative() && !value.isZero();
  const abs = value.abs();
  if (opts.compact) {
    return (neg ? "-" : "") + (showSymbol ? info.symbol : "") + compactNumber(abs, info.grouping);
  }
  const dp = opts.dp ?? info.minor;
  const fixed = abs.toFixed(dp, Decimal.ROUND_HALF_UP);
  const [intPart, frac] = fixed.split(".");
  const grouped = info.grouping === "indian" ? groupIndian(intPart) : groupWestern(intPart);
  return `${neg ? "-" : ""}${showSymbol ? info.symbol : ""}${grouped}${frac ? "." + frac : ""}`;
}

export function compactNumber(abs: Dec, grouping: "indian" | "western"): string {
  const fmt = (x: Dec, suffix: string) => `${x.toDecimalPlaces(2).toString()}${suffix}`;
  if (grouping === "indian") {
    if (abs.gte(1e7)) return fmt(abs.div(1e7), " Cr");
    if (abs.gte(1e5)) return fmt(abs.div(1e5), " L");
    if (abs.gte(1e3)) return fmt(abs.div(1e3), "K");
    return abs.toDecimalPlaces(2).toString();
  }
  if (abs.gte(1e9)) return fmt(abs.div(1e9), "B");
  if (abs.gte(1e6)) return fmt(abs.div(1e6), "M");
  if (abs.gte(1e3)) return fmt(abs.div(1e3), "K");
  return abs.toDecimalPlaces(2).toString();
}

/** Percent display from a decimal rate string ("0.12" -> "12.00%"). */
export function formatRate(rate: DecInput | null | undefined, dp = 2): string {
  if (rate === null || rate === undefined || rate === "") return "—";
  return `${dec(rate).times(100).toFixed(dp)}%`;
}

/** Parse user-entered money ("1,00,000.50") into a canonical decimal string. */
export function parseMoneyInput(raw: string): string | null {
  const cleaned = raw.replace(/[,\s₹$€£]/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  return new D(cleaned).toString();
}

/** Parse a percent input ("12.5") into a decimal rate string ("0.125"). */
export function parsePercentInput(raw: string): string | null {
  const cleaned = raw.replace(/[%\s]/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  return new D(cleaned).div(100).toString();
}

/** Mask all but the last 4 characters. */
export function maskTail(v: string | null | undefined, visible = 4): string {
  if (!v) return "—";
  const tail = v.slice(-visible);
  return `•••• ${tail}`;
}
