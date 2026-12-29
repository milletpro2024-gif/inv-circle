/**
 * Business-date utilities. Business dates are ISO "YYYY-MM-DD" strings with
 * no time zone; they are kept separate from UTC timestamps. All arithmetic is
 * done on UTC midnight so DST and local offsets never shift a date.
 */
export type BizDate = string;

export const BUSINESS_TZ = process.env.BUSINESS_TIMEZONE || "Asia/Kolkata";

const RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isBizDate(v: unknown): v is BizDate {
  if (typeof v !== "string" || !RE.test(v)) return false;
  const [y, m, d] = parts(v);
  return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}

export function parts(d: BizDate): [number, number, number] {
  const m = RE.exec(d);
  if (!m) throw new Error(`Invalid business date: ${d}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function make(y: number, m: number, d: number): BizDate {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function toUTC(d: BizDate): Date {
  const [y, m, day] = parts(d);
  return new Date(Date.UTC(y, m - 1, day));
}

export function fromUTC(dt: Date): BizDate {
  return make(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

export function daysInMonth(y: number, m: number): number {
  return [31, isLeapYear(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}

export function daysInYear(y: number): number {
  return isLeapYear(y) ? 366 : 365;
}

export function isMonthEnd(d: BizDate): boolean {
  const [y, m, day] = parts(d);
  return day === daysInMonth(y, m);
}

export function monthEnd(d: BizDate): BizDate {
  const [y, m] = parts(d);
  return make(y, m, daysInMonth(y, m));
}

export function addDays(d: BizDate, n: number): BizDate {
  const dt = toUTC(d);
  dt.setUTCDate(dt.getUTCDate() + n);
  return fromUTC(dt);
}

/**
 * Add calendar months. Day is clamped to month length. With `eom`, a start
 * date on the last day of its month stays on the last day of the target month.
 */
export function addMonths(d: BizDate, n: number, eom = false): BizDate {
  const [y, m, day] = parts(d);
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const dim = daysInMonth(ny, nm);
  if (eom && day === daysInMonth(y, m)) return make(ny, nm, dim);
  return make(ny, nm, Math.min(day, dim));
}

export function daysBetween(a: BizDate, b: BizDate): number {
  return Math.round((toUTC(b).getTime() - toUTC(a).getTime()) / 86400000);
}

export function compare(a: BizDate, b: BizDate): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
export const minDate = (a: BizDate, b: BizDate) => (a <= b ? a : b);
export const maxDate = (a: BizDate, b: BizDate) => (a >= b ? a : b);

export function weekday(d: BizDate): number {
  return toUTC(d).getUTCDay();
}

export type BusinessDayConvention = "none" | "following" | "modified_following" | "preceding";

export function isBusinessDay(d: BizDate, holidays: Set<string>, weekend: number[] = [0, 6]): boolean {
  return !weekend.includes(weekday(d)) && !holidays.has(d);
}

export function adjustBusinessDay(
  d: BizDate,
  convention: BusinessDayConvention,
  holidays: Set<string> = new Set(),
  weekend: number[] = [0, 6],
): BizDate {
  if (convention === "none") return d;
  const step = convention === "preceding" ? -1 : 1;
  let cur = d;
  let guard = 0;
  while (!isBusinessDay(cur, holidays, weekend) && guard++ < 31) cur = addDays(cur, step);
  if (convention === "modified_following" && parts(cur)[1] !== parts(d)[1]) {
    cur = d;
    guard = 0;
    while (!isBusinessDay(cur, holidays, weekend) && guard++ < 31) cur = addDays(cur, -1);
  }
  return cur;
}

export type Frequency = "weekly" | "monthly" | "quarterly" | "half_yearly" | "annual";

export const PERIODS_PER_YEAR: Record<Frequency, number> = {
  weekly: 52,
  monthly: 12,
  quarterly: 4,
  half_yearly: 2,
  annual: 1,
};

export function addPeriod(d: BizDate, f: Frequency, n = 1, eom = false): BizDate {
  switch (f) {
    case "weekly":
      return addDays(d, 7 * n);
    case "monthly":
      return addMonths(d, n, eom);
    case "quarterly":
      return addMonths(d, 3 * n, eom);
    case "half_yearly":
      return addMonths(d, 6 * n, eom);
    case "annual":
      return addMonths(d, 12 * n, eom);
  }
}

/** Today's business date in the configured business time zone. */
export function today(tz = BUSINESS_TZ): BizDate {
  return dateInTz(new Date(), tz);
}

export function dateInTz(dt: Date, tz = BUSINESS_TZ): BizDate {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  return fmt.format(dt);
}

/** DD/MM/YYYY display. */
export function formatDate(d: BizDate | null | undefined): string {
  if (!d) return "—";
  const [y, m, day] = parts(d.slice(0, 10));
  return `${String(day).padStart(2, "0")}/${String(m).padStart(2, "0")}/${y}`;
}

/** DD/MM/YYYY HH:mm in the business time zone for UTC timestamps. */
export function formatDateTime(ts: Date | string | null | undefined, tz = BUSINESS_TZ): string {
  if (!ts) return "—";
  const dt = typeof ts === "string" ? new Date(ts) : ts;
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return f.format(dt).replace(",", "");
}

/** Parse DD/MM/YYYY or YYYY-MM-DD into a BizDate. */
export function parseDateInput(raw: string): BizDate | null {
  const s = raw.trim();
  if (isBizDate(s)) return s;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) {
    const d = make(Number(m[3]), Number(m[2]), Number(m[1]));
    return isBizDate(d) ? d : null;
  }
  return null;
}

/** Indian financial year (Apr–Mar) bounds containing `d`. */
export function financialYear(d: BizDate): { start: BizDate; end: BizDate; label: string } {
  const [y, m] = parts(d);
  const startY = m >= 4 ? y : y - 1;
  return { start: make(startY, 4, 1), end: make(startY + 1, 3, 31), label: `FY ${startY}-${String((startY + 1) % 100).padStart(2, "0")}` };
}

export function monthKey(d: BizDate): string {
  return d.slice(0, 7);
}

export function monthLabel(key: string): string {
  const [y, m] = key.split("-").map(Number);
  return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1]} ${String(y).slice(2)}`;
}
