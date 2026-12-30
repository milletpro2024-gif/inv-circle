import Link from "next/link";
import type { ReactNode } from "react";
import clsx from "clsx";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CheckCircle2,
  CircleDashed,
  CircleDot,
  Clock,
  Inbox,
  Lock,
  PauseCircle,
  XCircle,
  ChevronLeft,
  ChevronRight,
  Search,
  Info,
} from "lucide-react";
import { formatMoney, formatRate } from "@/domain/money";
import { formatDate, formatDateTime } from "@/domain/dates";

export function PageHeader({ title, subtitle, actions, crumbs }: { title: string; subtitle?: ReactNode; actions?: ReactNode; crumbs?: { href: string; label: string }[] }) {
  return (
    <div className="mb-6 flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
      <div className="min-w-0">
        {crumbs && (
          <nav aria-label="Breadcrumb" className="mb-1.5 flex flex-wrap items-center gap-1 text-xs text-muted">
            {crumbs.map((c, i) => (
              <span key={c.href} className="flex items-center gap-1">
                {i > 0 && <span aria-hidden>/</span>}
                <Link href={c.href} className="hover:text-fg">
                  {c.label}
                </Link>
              </span>
            ))}
          </nav>
        )}
        <h1 className="truncate text-2xl font-bold tracking-tight text-fg">{title}</h1>
        {subtitle && <div className="mt-1 text-sm text-muted">{subtitle}</div>}
      </div>
      {actions && <div className="no-print flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Card({ title, subtitle, action, children, className, padded = true, id }: { title?: ReactNode; subtitle?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; padded?: boolean; id?: string }) {
  return (
    <section id={id} className={clsx("card min-w-0", className)}>
      {(title || action) && (
        <header className="flex items-start justify-between gap-3 px-5 pt-4">
          <div className="min-w-0">
            {title && <h2 className="text-sm font-semibold text-fg">{title}</h2>}
            {subtitle && <p className="mt-0.5 text-xs text-muted">{subtitle}</p>}
          </div>
          {action && <div className="no-print shrink-0">{action}</div>}
        </header>
      )}
      <div className={clsx(padded ? "p-5" : "", title && padded ? "pt-3" : "")}>{children}</div>
    </section>
  );
}

export function Money({ value, currency = "INR", compact, className, sign }: { value: string | null | undefined; currency?: string; compact?: boolean; className?: string; sign?: boolean }) {
  const neg = value?.startsWith("-");
  return (
    <span className={clsx("tabular-nums", className)} title={value ? formatMoney(value, currency) + ` ${currency}` : undefined}>
      {sign && !neg && value && value !== "0" && value !== "0.00" ? "+" : ""}
      {formatMoney(value ?? "0", currency, { compact })}
    </span>
  );
}

const PERIOD_DIV: Record<string, [number, string]> = { monthly: [12, "/ month"], quarterly: [4, "/ quarter"], half_yearly: [2, "/ half-year"], weekly: [52, "/ week"], daily: [365, "/ day"] };
/** Shows an annual rate, or, when the contract quotes per period (e.g. monthly), the quoted rate: "3.99% / month". */
export function Rate({ value, period }: { value: string | null | undefined; period?: string | null }) {
  if (!value) return <span className="tabular-nums">—</span>;
  const p = period ? PERIOD_DIV[period] : undefined;
  if (p) return <span className="tabular-nums whitespace-nowrap">{formatRate((Number(value) / p[0]).toFixed(10))} {p[1]}</span>;
  return <span className="tabular-nums">{formatRate(value)}</span>;
}

export function DateText({ value }: { value: string | null | undefined }) {
  return <time dateTime={value ?? undefined}>{formatDate(value)}</time>;
}

export function Kpi({
  label,
  value,
  currency,
  sub,
  href,
  tone = "cyan",
  compact = true,
  raw,
  hint,
}: {
  label: string;
  value?: string | null;
  currency?: string;
  sub?: ReactNode;
  href?: string;
  tone?: "cyan" | "gold" | "emerald" | "rose" | "violet" | "muted";
  compact?: boolean;
  raw?: ReactNode;
  hint?: string;
}) {
  const bar = { cyan: "bg-cyan", gold: "bg-gold", emerald: "bg-emerald", rose: "bg-rose", violet: "bg-violet", muted: "bg-subtle" }[tone];
  const inner = (
    <div className="relative h-full overflow-hidden rounded-[var(--radius-card)] border border-line-soft bg-surface p-4 transition-colors hover:border-line" style={{ boxShadow: "var(--shadow-card)" }}>
      <span aria-hidden className={clsx("absolute left-0 top-4 h-8 w-1 rounded-r", bar)} />
      <div className="flex items-center gap-1.5">
        <p className="label">{label}</p>
        {hint && (
          <span title={hint} className="text-subtle" aria-label={hint}>
            <Info size={12} />
          </span>
        )}
      </div>
      <p className="mt-2 whitespace-nowrap text-[clamp(1.2rem,0.9rem+0.9vw,1.75rem)] font-bold leading-none tracking-tight text-fg">
        {raw ?? <Money value={value} currency={currency} compact={compact} />}
        {currency && !raw && <span className="ml-1.5 align-middle text-xs font-semibold text-subtle">{currency}</span>}
      </p>
      {sub && <div className="mt-2 text-xs text-muted">{sub}</div>}
    </div>
  );
  return href ? (
    <Link href={href} className="block h-full focus-visible:outline-offset-4" aria-label={`${label}: view details`}>
      {inner}
    </Link>
  ) : (
    inner
  );
}

const STATUS_STYLES: Record<string, { tone: string; icon: typeof CheckCircle2 }> = {
  active: { tone: "text-emerald border-emerald/40 bg-emerald/10", icon: CheckCircle2 },
  posted: { tone: "text-emerald border-emerald/40 bg-emerald/10", icon: CheckCircle2 },
  paid: { tone: "text-emerald border-emerald/40 bg-emerald/10", icon: CheckCircle2 },
  applied: { tone: "text-emerald border-emerald/40 bg-emerald/10", icon: CheckCircle2 },
  approved: { tone: "text-emerald border-emerald/40 bg-emerald/10", icon: CheckCircle2 },
  matched: { tone: "text-emerald border-emerald/40 bg-emerald/10", icon: CheckCircle2 },
  succeeded: { tone: "text-emerald border-emerald/40 bg-emerald/10", icon: CheckCircle2 },
  resolved: { tone: "text-emerald border-emerald/40 bg-emerald/10", icon: CheckCircle2 },
  done: { tone: "text-emerald border-emerald/40 bg-emerald/10", icon: CheckCircle2 },
  delivered: { tone: "text-emerald border-emerald/40 bg-emerald/10", icon: CheckCircle2 },
  sent: { tone: "text-emerald border-emerald/40 bg-emerald/10", icon: CheckCircle2 },
  clean: { tone: "text-emerald border-emerald/40 bg-emerald/10", icon: CheckCircle2 },
  fully_settled: { tone: "text-emerald border-emerald/40 bg-emerald/10", icon: CheckCircle2 },
  pending: { tone: "text-gold border-gold/40 bg-gold/10", icon: Clock },
  pending_approval: { tone: "text-gold border-gold/40 bg-gold/10", icon: Clock },
  pending_acceptance: { tone: "text-gold border-gold/40 bg-gold/10", icon: Clock },
  funding_pending: { tone: "text-gold border-gold/40 bg-gold/10", icon: Clock },
  signed: { tone: "text-cyan border-cyan/40 bg-cyan/10", icon: CircleDot },
  due: { tone: "text-gold border-gold/40 bg-gold/10", icon: Clock },
  partially_paid: { tone: "text-gold border-gold/40 bg-gold/10", icon: CircleDot },
  partially_repaid: { tone: "text-cyan border-cyan/40 bg-cyan/10", icon: CircleDot },
  partial: { tone: "text-gold border-gold/40 bg-gold/10", icon: CircleDot },
  split: { tone: "text-cyan border-cyan/40 bg-cyan/10", icon: CircleDot },
  maturing: { tone: "text-gold border-gold/40 bg-gold/10", icon: Clock },
  queued: { tone: "text-gold border-gold/40 bg-gold/10", icon: Clock },
  running: { tone: "text-cyan border-cyan/40 bg-cyan/10", icon: CircleDot },
  open: { tone: "text-cyan border-cyan/40 bg-cyan/10", icon: CircleDot },
  in_progress: { tone: "text-cyan border-cyan/40 bg-cyan/10", icon: CircleDot },
  awaiting_user: { tone: "text-gold border-gold/40 bg-gold/10", icon: Clock },
  upcoming: { tone: "text-fg-2 border-line bg-surface-2", icon: CircleDashed },
  draft: { tone: "text-fg-2 border-line bg-surface-2", icon: CircleDashed },
  unmatched: { tone: "text-fg-2 border-line bg-surface-2", icon: CircleDashed },
  unreconciled: { tone: "text-fg-2 border-line bg-surface-2", icon: CircleDashed },
  invited: { tone: "text-fg-2 border-line bg-surface-2", icon: CircleDashed },
  matured: { tone: "text-violet border-violet/40 bg-violet/10", icon: CircleDot },
  renewed: { tone: "text-violet border-violet/40 bg-violet/10", icon: CircleDot },
  restructured: { tone: "text-violet border-violet/40 bg-violet/10", icon: CircleDot },
  superseded: { tone: "text-subtle border-line bg-surface-2", icon: CircleDashed },
  closed: { tone: "text-subtle border-line bg-surface-2", icon: Lock },
  on_hold: { tone: "text-gold border-gold/40 bg-gold/10", icon: PauseCircle },
  inactive: { tone: "text-subtle border-line bg-surface-2", icon: PauseCircle },
  ignored: { tone: "text-subtle border-line bg-surface-2", icon: PauseCircle },
  skipped: { tone: "text-subtle border-line bg-surface-2", icon: PauseCircle },
  cancelled: { tone: "text-subtle border-line bg-surface-2", icon: XCircle },
  overdue: { tone: "text-rose border-rose/40 bg-rose/10", icon: AlertTriangle },
  rejected: { tone: "text-rose border-rose/40 bg-rose/10", icon: XCircle },
  reversed: { tone: "text-rose border-rose/40 bg-rose/10", icon: XCircle },
  failed: { tone: "text-rose border-rose/40 bg-rose/10", icon: XCircle },
  dead: { tone: "text-rose border-rose/40 bg-rose/10", icon: XCircle },
  exception: { tone: "text-rose border-rose/40 bg-rose/10", icon: AlertTriangle },
  infected: { tone: "text-rose border-rose/40 bg-rose/10", icon: AlertTriangle },
  locked: { tone: "text-rose border-rose/40 bg-rose/10", icon: Lock },
  deactivated: { tone: "text-rose border-rose/40 bg-rose/10", icon: XCircle },
  urgent: { tone: "text-rose border-rose/40 bg-rose/10", icon: AlertTriangle },
  high: { tone: "text-gold border-gold/40 bg-gold/10", icon: AlertTriangle },
  normal: { tone: "text-fg-2 border-line bg-surface-2", icon: CircleDot },
  low: { tone: "text-subtle border-line bg-surface-2", icon: CircleDashed },
  projected: { tone: "text-violet border-violet/40 bg-violet/10", icon: CircleDashed },
  internal: { tone: "text-gold border-gold/40 bg-gold/10", icon: Lock },
  investor: { tone: "text-cyan border-cyan/40 bg-cyan/10", icon: CircleDot },
};

export function humanize(s: string) {
  return s.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

/** Status pill — always icon + text, never colour alone. */
export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const st = STATUS_STYLES[status] ?? { tone: "text-fg-2 border-line bg-surface-2", icon: CircleDot };
  const Icon = st.icon;
  return (
    <span className={clsx("inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-semibold", st.tone)}>
      <Icon size={12} aria-hidden />
      {label ?? humanize(status)}
    </span>
  );
}

export function AsOf({ asOf, generatedAt, note }: { asOf: string; generatedAt?: string; note?: string }) {
  return (
    <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
      <Clock size={12} aria-hidden />
      <span>
        As of <strong className="text-fg-2">{formatDate(asOf)}</strong>
      </span>
      {generatedAt && <span>· refreshed {formatDateTime(generatedAt)}</span>}
      {note && <span>· {note}</span>}
    </p>
  );
}

export function EmptyState({ title, body, action, icon }: { title: string; body?: ReactNode; action?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-line px-6 py-12 text-center">
      <div className="mb-3 rounded-full bg-surface-2 p-3 text-muted">{icon ?? <Inbox size={22} aria-hidden />}</div>
      <p className="font-semibold text-fg">{title}</p>
      {body && <p className="mt-1 max-w-md text-sm text-muted">{body}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function Notice({ tone = "info", title, children }: { tone?: "info" | "warn" | "error" | "success"; title?: string; children?: ReactNode }) {
  const t = {
    info: "border-cyan/30 bg-cyan/5 text-fg-2",
    warn: "border-gold/40 bg-gold/10 text-fg-2",
    error: "border-rose/40 bg-rose/10 text-fg-2",
    success: "border-emerald/40 bg-emerald/10 text-fg-2",
  }[tone];
  const Icon = { info: Info, warn: AlertTriangle, error: XCircle, success: CheckCircle2 }[tone];
  return (
    <div role={tone === "error" ? "alert" : "status"} className={clsx("flex gap-3 rounded-xl border px-4 py-3 text-sm", t)}>
      <Icon size={18} className="mt-0.5 shrink-0" aria-hidden />
      <div>
        {title && <p className="font-semibold text-fg">{title}</p>}
        {children}
      </div>
    </div>
  );
}

export function Flash({ sp }: { sp: Record<string, string | string[] | undefined> }) {
  const ok = typeof sp.ok === "string" ? sp.ok : null;
  const err = typeof sp.err === "string" ? sp.err : null;
  if (!ok && !err) return null;
  return <div className="mb-4">{ok ? <Notice tone="success">{ok}</Notice> : <Notice tone="error">{err}</Notice>}</div>;
}

export function DL({ items, cols = 2 }: { items: [ReactNode, ReactNode][]; cols?: 1 | 2 | 3 | 4 }) {
  return (
    <dl className={clsx("grid gap-x-6 gap-y-3 text-sm", { 1: "grid-cols-1", 2: "grid-cols-1 sm:grid-cols-2", 3: "grid-cols-1 sm:grid-cols-3", 4: "grid-cols-2 lg:grid-cols-4" }[cols])}>
      {items.map(([k, v], i) => (
        <div key={i} className="min-w-0">
          <dt className="label">{k}</dt>
          <dd className="mt-1 break-words text-fg-2">{v ?? "—"}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface Col<T> {
  key: string;
  label: string;
  numeric?: boolean;
  sortable?: boolean;
  className?: string;
  render?: (row: T) => ReactNode;
  /** show on mobile cards (default true) */
  mobile?: boolean;
  /** hide this column on narrower desktop widths so key columns stay visible */
  hideBelow?: "lg" | "xl" | "2xl";
  /** keep the cell on one line */
  nowrap?: boolean;
}

const HIDE: Record<NonNullable<Col<unknown>["hideBelow"]>, string> = { lg: "hidden lg:table-cell", xl: "hidden xl:table-cell", "2xl": "hidden 2xl:table-cell" };

function qs(base: Record<string, string | string[] | undefined>, patch: Record<string, string | number | null | undefined>) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(base)) if (typeof v === "string" && v) p.set(k, v);
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined || v === "") p.delete(k);
    else p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** Server-rendered table: URL-driven search, sort, pagination; sticky header; card layout on mobile. */
export function DataTable<T extends Record<string, unknown>>({
  columns,
  rows,
  rowKey,
  basePath,
  sp = {},
  total,
  page = 1,
  pageSize = 25,
  empty,
  rowHref,
  caption,
}: {
  columns: Col<T>[];
  rows: T[];
  rowKey: (r: T) => string;
  basePath: string;
  sp?: Record<string, string | string[] | undefined>;
  total?: number;
  page?: number;
  pageSize?: number;
  empty?: ReactNode;
  rowHref?: (r: T) => string;
  caption?: string;
}) {
  const sort = typeof sp.sort === "string" ? sp.sort : undefined;
  const dir = sp.dir === "desc" ? "desc" : "asc";
  if (!rows.length) return <>{empty ?? <EmptyState title="Nothing to show" body="No records match the current filters." />}</>;
  const pages = total !== undefined ? Math.max(1, Math.ceil(total / pageSize)) : 1;
  const cell = (c: Col<T>, r: T) => (c.render ? c.render(r) : ((r[c.key] as ReactNode) ?? "—"));
  return (
    <div>
      <div className="table-wrap hidden md:block">
        <table className="data-table">
          {caption && <caption className="sr-only">{caption}</caption>}
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} scope="col" className={clsx(c.numeric && "text-right", c.hideBelow && HIDE[c.hideBelow], c.className)} aria-sort={sort === c.key ? (dir === "asc" ? "ascending" : "descending") : undefined}>
                  {c.sortable ? (
                    <Link href={`${basePath}${qs(sp, { sort: c.key, dir: sort === c.key && dir === "asc" ? "desc" : "asc", page: null })}`} className={clsx("inline-flex items-center gap-1 hover:text-fg", c.numeric && "flex-row-reverse")}>
                      {c.label}
                      {sort === c.key ? dir === "asc" ? <ArrowUp size={12} /> : <ArrowDown size={12} /> : <ArrowUpDown size={12} className="opacity-50" />}
                    </Link>
                  ) : (
                    c.label
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={rowKey(r)}>
                {columns.map((c, i) => (
                  <td key={c.key} className={clsx(c.numeric && "num", c.nowrap && "whitespace-nowrap", c.hideBelow && HIDE[c.hideBelow], c.className)}>
                    {i === 0 && rowHref ? (
                      <Link href={rowHref(r)} className="font-semibold text-cyan hover:underline">
                        {cell(c, r)}
                      </Link>
                    ) : (
                      cell(c, r)
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="space-y-2 md:hidden" aria-label={caption}>
        {rows.map((r) => (
          <li key={rowKey(r)} className="card p-4">
            {columns
              .filter((c) => c.mobile !== false)
              .map((c, i) => (
                <div key={c.key} className={clsx("flex items-start justify-between gap-3 py-1 text-sm", i === 0 && "pb-2")}>
                  <span className="label shrink-0">{c.label}</span>
                  <span className={clsx("min-w-0 text-right text-fg-2", i === 0 && "font-semibold text-fg")}>
                    {i === 0 && rowHref ? (
                      <Link href={rowHref(r)} className="text-cyan">
                        {cell(c, r)}
                      </Link>
                    ) : (
                      cell(c, r)
                    )}
                  </span>
                </div>
              ))}
          </li>
        ))}
      </ul>
      {total !== undefined && total > pageSize && (
        <nav className="mt-3 flex items-center justify-between text-sm text-muted" aria-label="Pagination">
          <span>
            {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, total)} of {total}
          </span>
          <div className="flex gap-2">
            {page > 1 ? (
              <Link className="btn-secondary" href={`${basePath}${qs(sp, { page: page - 1 })}`} aria-label="Previous page">
                <ChevronLeft size={16} /> Prev
              </Link>
            ) : (
              <span className="btn-secondary opacity-40" aria-disabled>
                <ChevronLeft size={16} /> Prev
              </span>
            )}
            {page < pages ? (
              <Link className="btn-secondary" href={`${basePath}${qs(sp, { page: page + 1 })}`} aria-label="Next page">
                Next <ChevronRight size={16} />
              </Link>
            ) : (
              <span className="btn-secondary opacity-40" aria-disabled>
                Next <ChevronRight size={16} />
              </span>
            )}
          </div>
        </nav>
      )}
    </div>
  );
}

/** GET filter bar; values persist in the URL so views can be saved and shared. */
export function FilterBar({ action, children, q, placeholder = "Search…", exportHref }: { action: string; children?: ReactNode; q?: string; placeholder?: string; exportHref?: string }) {
  return (
    <form action={action} method="get" className="no-print mb-4 flex flex-wrap items-end gap-2" role="search">
      <label className="relative w-full min-w-[200px] 2xl:w-auto 2xl:flex-1">
        <span className="sr-only">Search</span>
        <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" aria-hidden />
        <input name="q" defaultValue={q} placeholder={placeholder} className="input pl-9" />
      </label>
      {children}
      <div className="flex shrink-0 items-end gap-2">
        <button className="btn-secondary" type="submit">
          Apply
        </button>
        <Link href={action} className="btn-ghost">
          Reset
        </Link>
      </div>
      {exportHref && (
        <a href={exportHref} className="btn-ghost">
          Export CSV
        </a>
      )}
    </form>
  );
}

export function SelectFilter({ name, label, value, options }: { name: string; label: string; value?: string; options: { value: string; label: string }[] }) {
  return (
    <label className="flex min-w-[140px] flex-1 flex-col gap-1 2xl:flex-none">
      <span className="label">{label}</span>
      <select name={name} defaultValue={value ?? ""} className="input">
        <option value="">All</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Tabs({ tabs, active, base }: { tabs: { key: string; label: string; count?: number }[]; active: string; base: string }) {
  return (
    <nav className="no-print mb-4 flex flex-wrap gap-x-1 border-b border-line-soft" aria-label="Sections">
      {tabs.map((t) => (
        <Link
          key={t.key}
          href={`${base}${base.includes("?") ? "&" : "?"}tab=${t.key}`}
          aria-current={active === t.key ? "page" : undefined}
          className={clsx(
            "-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-semibold transition-colors",
            active === t.key ? "border-cyan text-fg" : "border-transparent text-muted hover:text-fg",
          )}
        >
          {t.label}
          {t.count !== undefined && <span className="ml-1.5 rounded-full bg-surface-2 px-1.5 text-[11px] text-muted">{t.count}</span>}
        </Link>
      ))}
    </nav>
  );
}

export function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mt-8">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-base font-semibold">{title}</h2>
        {action}
      </div>
      {children}
    </div>
  );
}

export function ProgressBar({ value, label }: { value: number; label: string }) {
  const v = Math.max(0, Math.min(100, value));
  return (
    <div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-surface-2" role="progressbar" aria-valuenow={Math.round(v)} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
        <div className="h-full rounded-full bg-cyan" style={{ width: `${v}%` }} />
      </div>
      <p className="mt-1 text-xs text-muted">
        {label}: {v.toFixed(1)}%
      </p>
    </div>
  );
}

export function sp1(v: string | string[] | undefined): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}
