"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { formatMoney, compactNumber, dec, CURRENCIES } from "@/domain/money";
import { monthLabel } from "@/domain/dates";

export const PALETTE = { cyan: "#00BBD8", gold: "#E6B85C", emerald: "#34D399", violet: "#A78BFA", rose: "#FB7185", slate: "#7C86AA", blue: "#60A5FA" };
const SERIES_COLORS = [PALETTE.cyan, PALETTE.gold, PALETTE.emerald, PALETTE.violet, PALETTE.blue, PALETTE.rose];

export interface SeriesDef {
  key: string;
  label: string;
  color?: string;
  /** dashed = projected */
  projected?: boolean;
}

type Datum = Record<string, string | number | null>;

function toNum(rows: Datum[], keys: string[]) {
  // Charts are a presentation layer: decimal strings are converted only for plotting.
  return rows.map((r) => {
    const o: Datum = { ...r };
    for (const k of keys) o[k] = r[k] === null || r[k] === undefined ? 0 : Number(dec(String(r[k])).toFixed(2));
    return o;
  });
}

function MoneyTooltip({ active, payload, label, currency, labelFormat }: { active?: boolean; payload?: { name: string; value: number; color: string; dataKey: string }[]; label?: string; currency: string; labelFormat?: (l: string) => string }) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-lg border border-line bg-ink-2 px-3 py-2 text-xs shadow-xl">
      <p className="mb-1 font-semibold text-fg">{labelFormat ? labelFormat(String(label)) : label}</p>
      {payload.map((p) => (
        <p key={p.dataKey} className="flex items-center justify-between gap-4 text-fg-2">
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2 w-2 rounded-full" style={{ background: p.color }} aria-hidden />
            {p.name}
          </span>
          <span className="tabular-nums font-semibold text-fg">{formatMoney(String(p.value), currency)}</span>
        </p>
      ))}
    </div>
  );
}

const axisTick = { fill: "#A3ACC9", fontSize: 11 };

export function TimeRange({ value, onChange, options = [3, 6, 12] }: { value: number; onChange: (v: number) => void; options?: number[] }) {
  return (
    <div role="group" aria-label="Time range" className="inline-flex rounded-lg border border-line bg-ink-2 p-0.5">
      {options.map((o) => (
        <button key={o} type="button" onClick={() => onChange(o)} aria-pressed={value === o} className={`rounded-md px-2 py-1 text-xs font-semibold ${value === o ? "bg-surface-2 text-fg" : "text-muted hover:text-fg"}`}>
          {o}M
        </button>
      ))}
    </div>
  );
}

/**
 * Monthly money chart (bar / line / area) with tooltips, legend, unit label,
 * time-range filter, drill-down on click and an accessible data table fallback.
 */
export function MoneyChart({
  data,
  series,
  currency,
  kind = "bar",
  xKey = "month",
  height = 220,
  drillHref,
  rangeFilter = true,
  stacked,
  title,
}: {
  data: Datum[];
  series: SeriesDef[];
  currency: string;
  kind?: "bar" | "line" | "area";
  xKey?: string;
  height?: number;
  /** URL template; "{x}" is replaced by the clicked period/bucket. */
  drillHref?: string;
  rangeFilter?: boolean;
  stacked?: boolean;
  title: string;
}) {
  const [range, setRange] = useState(12);
  const [showTable, setShowTable] = useState(false);
  const router = useRouter();
  const rows = useMemo(() => toNum(rangeFilter ? data.slice(-range) : data, series.map((s) => s.key)), [data, range, series, rangeFilter]);
  const empty = rows.every((r) => series.every((s) => !r[s.key]));
  const fmtX = (v: string) => (/^\d{4}-\d{2}$/.test(v) ? monthLabel(v) : v);
  const unit = `${CURRENCIES[currency]?.symbol ?? ""} ${currency}`;
  const onClick = (e: unknown) => {
    const label = (e as { activeLabel?: string })?.activeLabel;
    if (drillHref && label) router.push(drillHref.replace("{x}", encodeURIComponent(String(label))));
  };
  const common = { data: rows, margin: { top: 8, right: 8, left: 0, bottom: 0 }, onClick, style: drillHref ? { cursor: "pointer" } : undefined };
  const axes = (
    <>
      <CartesianGrid stroke="#2E3559" vertical={false} />
      <XAxis dataKey={xKey} tick={axisTick} tickFormatter={fmtX} axisLine={false} tickLine={false} />
      <YAxis tick={axisTick} tickFormatter={(v: number) => compactNumber(dec(v), CURRENCIES[currency]?.grouping ?? "western")} axisLine={false} tickLine={false} width={56} />
      <Tooltip content={<MoneyTooltip currency={currency} labelFormat={fmtX} />} cursor={{ fill: "rgba(255,255,255,0.04)" }} />
      <Legend wrapperStyle={{ fontSize: 11, color: "#A3ACC9" }} iconType="circle" iconSize={8} />
    </>
  );
  return (
    <figure aria-label={`${title} chart in ${currency}`}>
      <div className="mb-2 flex flex-wrap-reverse items-center justify-between gap-2">
        <figcaption className="text-[11px] text-subtle">{unit}{drillHref ? " · click to drill down" : ""}</figcaption>
        <div className="ml-auto flex items-center gap-2">
          {rangeFilter && <TimeRange value={range} onChange={setRange} />}
          <button type="button" className="text-[11px] text-muted underline hover:text-fg" onClick={() => setShowTable((s) => !s)} aria-expanded={showTable}>
            {showTable ? "Chart" : "Table"}
          </button>
        </div>
      </div>
      {empty ? (
        <div className="grid place-items-center rounded-lg border border-dashed border-line text-sm text-muted" style={{ height }}>
          No data for this period
        </div>
      ) : showTable ? (
        <div className="overflow-auto" style={{ maxHeight: height }}>
          <table className="data-table text-xs">
            <thead>
              <tr>
                <th>Period</th>
                {series.map((s) => (
                  <th key={s.key} className="text-right">
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={String(r[xKey])}>
                  <td>{fmtX(String(r[xKey]))}</td>
                  {series.map((s) => (
                    <td key={s.key} className="num">
                      {formatMoney(String(r[s.key] ?? 0), currency)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div style={{ height }}>
          <ResponsiveContainer width="100%" height="100%">
            {kind === "bar" ? (
              <BarChart {...common} barCategoryGap="28%">
                {axes}
                {series.map((s, i) => (
                  <Bar key={s.key} dataKey={s.key} name={s.label} fill={s.color ?? SERIES_COLORS[i]} radius={[4, 4, 0, 0]} stackId={stacked ? "a" : undefined} fillOpacity={s.projected ? 0.45 : 1} isAnimationActive={false} />
                ))}
              </BarChart>
            ) : kind === "line" ? (
              <LineChart {...common}>
                {axes}
                {series.map((s, i) => (
                  <Line key={s.key} dataKey={s.key} name={s.label} stroke={s.color ?? SERIES_COLORS[i]} strokeWidth={2} dot={false} strokeDasharray={s.projected ? "5 4" : undefined} isAnimationActive={false} />
                ))}
              </LineChart>
            ) : (
              <AreaChart {...common}>
                <defs>
                  {series.map((s, i) => (
                    <linearGradient key={s.key} id={`g-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={s.color ?? SERIES_COLORS[i]} stopOpacity={0.35} />
                      <stop offset="100%" stopColor={s.color ?? SERIES_COLORS[i]} stopOpacity={0} />
                    </linearGradient>
                  ))}
                </defs>
                {axes}
                {series.map((s, i) => (
                  <Area key={s.key} dataKey={s.key} name={s.label} stroke={s.color ?? SERIES_COLORS[i]} fill={`url(#g-${s.key})`} strokeWidth={2} stackId={stacked ? "a" : undefined} strokeDasharray={s.projected ? "5 4" : undefined} isAnimationActive={false} />
                ))}
              </AreaChart>
            )}
          </ResponsiveContainer>
        </div>
      )}
    </figure>
  );
}

export function DonutChart({ data, currency, height = 200, title, drillHref }: { data: { name: string; value: string; id?: string }[]; currency: string; height?: number; title: string; /** URL template; "{id}" is replaced by the slice id */ drillHref?: string }) {
  const router = useRouter();
  const rows = data.map((d) => ({ ...d, v: Number(dec(d.value).toFixed(2)) })).filter((d) => d.v > 0);
  const total = rows.reduce((a, r) => a + r.v, 0);
  if (!rows.length) return <div className="grid place-items-center rounded-lg border border-dashed border-line text-sm text-muted" style={{ height }}>No outstanding balances</div>;
  return (
    <figure aria-label={`${title} in ${currency}`} className="flex min-w-0 flex-col items-center gap-3 2xl:flex-row">
      <div style={{ height, width: height }} className="shrink-0">
        <ResponsiveContainer>
          <PieChart>
            <Pie data={rows} dataKey="v" nameKey="name" innerRadius="62%" outerRadius="95%" paddingAngle={2} stroke="none" isAnimationActive={false} onClick={(_: unknown, index: number) => { const id = rows[index]?.id; if (id && drillHref) router.push(drillHref.replace("{id}", id)); }} style={drillHref ? { cursor: "pointer" } : undefined}>
              {rows.map((_, i) => (
                <Cell key={i} fill={SERIES_COLORS[i % SERIES_COLORS.length]} />
              ))}
            </Pie>
            <Tooltip content={<MoneyTooltip currency={currency} />} />
          </PieChart>
        </ResponsiveContainer>
      </div>
      <ul className="w-full min-w-0 space-y-1.5 text-xs">
        {rows.map((r, i) => (
          <li key={r.name} className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 items-center gap-2 text-fg-2">
              <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: SERIES_COLORS[i % SERIES_COLORS.length] }} aria-hidden />
              <span className="truncate">{r.name}</span>
            </span>
            <span className="tabular-nums text-muted">
              {formatMoney(r.value, currency, { compact: true })} · {((r.v / total) * 100).toFixed(1)}%
            </span>
          </li>
        ))}
      </ul>
    </figure>
  );
}
