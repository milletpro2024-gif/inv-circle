"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import clsx from "clsx";
import { Calculator, Loader2 } from "lucide-react";
import { ActionForm, SelectField } from "./forms";
import { dec, formatMoney, formatRate } from "@/domain/money";
import { formatDate, addDays, addMonths } from "@/domain/dates";
import type { AgreementTerms } from "@/domain/interest/types";
import { DAY_COUNT_LABELS, BASIS_LABELS, PATTERN_LABELS, REGIME_LABELS } from "@/domain/interest/types";
import type { ActionState } from "@/server/action";

type F = Record<string, string>;
type Action = (prev: ActionState, fd: FormData) => Promise<ActionState>;

const pct = (v: string) => {
  try {
    return v.trim() === "" ? "" : dec(v.trim()).div(100).toString();
  } catch {
    return "NaN";
  }
};
const toPct = (v: string | null | undefined) => (v === null || v === undefined || v === "" ? "" : dec(v).times(100).toString());
const rowsOf = (s: string) => s.split(/\r?\n/).map((l) => l.split(",").map((x) => x.trim())).filter((r) => r.some(Boolean));

type Override = NonNullable<AgreementTerms["interest"]["periodOverrides"]>[number];
function parseOverrides(json: string | undefined): Override[] | null {
  try {
    const list = JSON.parse(json || "[]") as Override[];
    return Array.isArray(list) && list.length ? list : null;
  } catch {
    return null;
  }
}

export function buildTerms(f: F): AgreementTerms {
  let regime: AgreementTerms["interest"]["regime"];
  switch (f.regimeKind) {
    case "floating":
      regime = {
        kind: "floating",
        benchmark: f.benchmark || "BENCHMARK",
        spread: pct(f.spread || "0"),
        floor: f.floor ? pct(f.floor) : null,
        cap: f.cap ? pct(f.cap) : null,
        resets: rowsOf(f.resetsText).map(([d, r, src]) => ({ effectiveFrom: d, benchmarkRate: pct(r ?? ""), source: src || undefined })),
      };
      break;
    case "step":
      regime = { kind: "step", steps: rowsOf(f.stepsText).map(([from, to, r]) => ({ from, to: to || null, rate: pct(r ?? "") })) };
      break;
    case "tiered":
      regime = { kind: "tiered", mode: (f.tieredMode || "marginal") as "marginal", slabs: rowsOf(f.slabsText).map(([upTo, r]) => ({ upTo: upTo ? upTo.replace(/,/g, "") : null, rate: pct(r ?? "") })) };
      break;
    case "zero":
      regime = { kind: "zero" };
      break;
    case "custom":
      regime = { kind: "custom", rows: rowsOf(f.customText).map(([from, r]) => ({ from, rate: pct(r ?? "") })) };
      break;
    default:
      regime = { kind: "fixed", rate: pct(f.rate || "0"), period: (f.ratePeriod || "annual") as "annual" };
  }
  const order = (f.allocation || "fees,penalty,interest,principal").split(",") as AgreementTerms["repayment"]["allocationOrder"];
  const t: AgreementTerms = {
    currency: f.currency || "INR",
    principal: (f.principal || "0").replace(/,/g, ""),
    startDate: f.startDate,
    maturityDate: f.maturityDate,
    interest: {
      basis: f.basis as AgreementTerms["interest"]["basis"],
      dayCount: f.dayCount as AgreementTerms["interest"]["dayCount"],
      regime,
      compounding: (f.basis === "compound" ? f.compounding || "monthly" : "none") as AgreementTerms["interest"]["compounding"],
      accrual: (f.accrual || "daily") as "daily",
      interestPayment: (f.interestPayment || "periodic") as "periodic",
      upfrontDiscount: f.upfrontDiscount ? f.upfrontDiscount.replace(/,/g, "") : null,
      periodOverrides: parseOverrides(f.overridesJson),
      overdue:
        f.overdueKind === "rate"
          ? { kind: "rate", annualRate: pct(f.overdueRate || "0"), graceDays: Number(f.overdueGrace || 0) }
          : f.overdueKind === "charge"
            ? { kind: "charge", amount: (f.overdueAmount || "0").replace(/,/g, ""), graceDays: Number(f.overdueGrace || 0) }
            : null,
    },
    repayment: {
      pattern: f.pattern as AgreementTerms["repayment"]["pattern"],
      frequency: (f.frequency || "monthly") as "monthly",
      firstDueDate: f.firstDueDate || null,
      balloonAmount: f.pattern === "balloon" ? (f.balloonAmount || "").replace(/,/g, "") || null : null,
      customPrincipal: f.pattern === "custom" ? rowsOf(f.customPrincipalText).map(([date, amount]) => ({ date, amount: (amount ?? "").replace(/,/g, "") })) : undefined,
      moratorium: Number(f.morMonths || 0) > 0 ? { months: Number(f.morMonths), type: (f.morType || "principal") as "principal", interestTreatment: (f.morTreatment || "accrue") as "accrue" } : null,
      businessDay: (f.businessDay || "following") as "following",
      endOfMonth: f.endOfMonth === "true",
      allocationOrder: order,
      graceDays: Number(f.graceDays || 0),
    },
    tranches: rowsOf(f.tranchesText).length ? rowsOf(f.tranchesText).map(([date, amount, ref]) => ({ date, amount: (amount ?? "").replace(/,/g, ""), ref: ref || undefined })) : undefined,
    fees: rowsOf(f.feesText).length ? rowsOf(f.feesText).map(([name, amount, dueDate]) => ({ name, amount: (amount ?? "").replace(/,/g, ""), dueDate: dueDate || null })) : undefined,
    prepayment: { allowed: f.prepayAllowed !== "false", lockInMonths: Number(f.lockIn || 0), penaltyRate: f.prepayPenalty ? pct(f.prepayPenalty) : null },
    collateral: f.collateral || null,
    customRules: f.customRules || null,
  };
  return t;
}

export function fieldsFromTerms(t?: AgreementTerms | null): F {
  const today = new Date().toISOString().slice(0, 10);
  if (!t)
    return {
      currency: "INR",
      principal: "1000000",
      startDate: today,
      maturityDate: addMonths(today, 12),
      basis: "reducing_balance",
      dayCount: "ACT_365F",
      regimeKind: "fixed",
      rate: "12",
      ratePeriod: "annual",
      compounding: "monthly",
      accrual: "daily",
      interestPayment: "periodic",
      pattern: "emi",
      frequency: "monthly",
      businessDay: "following",
      endOfMonth: "false",
      allocation: "fees,penalty,interest,principal",
      overdueKind: "rate",
      overdueRate: "2",
      overdueGrace: "7",
      resetsText: `${today}, 6.5, RBI repo`,
      spread: "5",
      benchmark: "REPO",
      stepsText: `${today}, ${addMonths(today, 6)}, 11\n${addMonths(today, 6)}, , 13`,
      tieredMode: "marginal",
      slabsText: "2500000, 11\n, 12.5",
      customText: `${today}, 12`,
      tranchesText: "",
      feesText: "",
      customPrincipalText: "",
      prepayAllowed: "true",
      overridesJson: "[]",
    };
  const r = t.interest.regime;
  return {
    ...fieldsFromTerms(null),
    currency: t.currency,
    principal: t.principal,
    startDate: t.startDate,
    maturityDate: t.maturityDate,
    basis: t.interest.basis,
    dayCount: t.interest.dayCount,
    regimeKind: r.kind,
    rate: r.kind === "fixed" ? toPct(r.rate) : "",
    ratePeriod: r.kind === "fixed" ? r.period ?? "annual" : "annual",
    benchmark: r.kind === "floating" ? r.benchmark : "",
    spread: r.kind === "floating" ? toPct(r.spread) : "",
    floor: r.kind === "floating" ? toPct(r.floor) : "",
    cap: r.kind === "floating" ? toPct(r.cap) : "",
    resetsText: r.kind === "floating" ? r.resets.map((x) => `${x.effectiveFrom}, ${toPct(x.benchmarkRate)}${x.source ? `, ${x.source}` : ""}`).join("\n") : "",
    stepsText: r.kind === "step" ? r.steps.map((s) => `${s.from}, ${s.to ?? ""}, ${toPct(s.rate)}`).join("\n") : "",
    tieredMode: r.kind === "tiered" ? r.mode : "marginal",
    slabsText: r.kind === "tiered" ? r.slabs.map((s) => `${s.upTo ?? ""}, ${toPct(s.rate)}`).join("\n") : "",
    customText: r.kind === "custom" ? r.rows.map((x) => `${x.from}, ${toPct(x.rate)}`).join("\n") : "",
    compounding: t.interest.compounding === "none" ? "monthly" : t.interest.compounding,
    accrual: t.interest.accrual,
    interestPayment: t.interest.interestPayment,
    upfrontDiscount: t.interest.upfrontDiscount ?? "",
    overdueKind: t.interest.overdue?.kind ?? "none",
    overdueRate: t.interest.overdue?.kind === "rate" ? toPct(t.interest.overdue.annualRate) : "",
    overdueAmount: t.interest.overdue?.kind === "charge" ? t.interest.overdue.amount : "",
    overdueGrace: String(t.interest.overdue?.graceDays ?? 0),
    pattern: t.repayment.pattern,
    frequency: t.repayment.frequency,
    firstDueDate: t.repayment.firstDueDate ?? "",
    balloonAmount: t.repayment.balloonAmount ?? "",
    customPrincipalText: (t.repayment.customPrincipal ?? []).map((c) => `${c.date}, ${c.amount}`).join("\n"),
    morMonths: String(t.repayment.moratorium?.months ?? 0),
    morType: t.repayment.moratorium?.type ?? "principal",
    morTreatment: t.repayment.moratorium?.interestTreatment ?? "accrue",
    businessDay: t.repayment.businessDay,
    endOfMonth: String(t.repayment.endOfMonth),
    allocation: t.repayment.allocationOrder.join(","),
    graceDays: String(t.repayment.graceDays ?? 0),
    tranchesText: (t.tranches ?? []).map((x) => `${x.date}, ${x.amount}${x.ref ? `, ${x.ref}` : ""}`).join("\n"),
    feesText: (t.fees ?? []).map((x) => `${x.name}, ${x.amount}, ${x.dueDate ?? ""}`).join("\n"),
    prepayAllowed: String(t.prepayment?.allowed ?? true),
    lockIn: String(t.prepayment?.lockInMonths ?? 0),
    prepayPenalty: toPct(t.prepayment?.penaltyRate),
    collateral: t.collateral ?? "",
    customRules: t.customRules ?? "",
    overridesJson: JSON.stringify(t.interest.periodOverrides ?? []),
  };
}

function In({ f, set, k, label, type = "text", hint, placeholder, step }: { f: F; set: (k: string, v: string) => void; k: string; label: string; type?: string; hint?: string; placeholder?: string; step?: string }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="label">{label}</span>
      <input className="input" type={type} value={f[k] ?? ""} onChange={(e) => set(k, e.target.value)} placeholder={placeholder} step={step} data-label={label} />
      {hint && <span className="text-xs text-subtle">{hint}</span>}
    </label>
  );
}
function Sel({ f, set, k, label, options, hint }: { f: F; set: (k: string, v: string) => void; k: string; label: string; options: [string, string][]; hint?: string }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="label">{label}</span>
      <select className="input" value={f[k] ?? ""} onChange={(e) => set(k, e.target.value)} data-label={label}>
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
      {hint && <span className="text-xs text-subtle">{hint}</span>}
    </label>
  );
}
function Area({ f, set, k, label, hint, rows = 3 }: { f: F; set: (k: string, v: string) => void; k: string; label: string; hint?: string; rows?: number }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="label">{label}</span>
      <textarea className="input font-mono text-xs" rows={rows} value={f[k] ?? ""} onChange={(e) => set(k, e.target.value)} />
      {hint && <span className="text-xs text-subtle">{hint}</span>}
    </label>
  );
}

/** Admin editor for per-instalment interest amounts (e.g. a negotiated first broken period). */
function OverridesEditor({ f, set, instalments, cur }: { f: F; set: (k: string, v: string) => void; instalments: PreviewData["instalments"]; cur: string }) {
  const list = parseOverrides(f.overridesJson) ?? [];
  const [seq, setSeq] = useState("1");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [scope, setScope] = useState<"one" | "from" | "all">("one");
  const save = (next: Override[]) => set("overridesJson", JSON.stringify(next));
  const chosen = instalments.find((i) => String(i.seq) === seq);
  const value = amount.replace(/,/g, "").trim();
  const valid = /^\d+(\.\d{1,2})?$/.test(value);
  const targets = !chosen ? [] : scope === "all" ? instalments : scope === "from" ? instalments.filter((i) => i.seq >= chosen.seq) : [chosen];
  const add = () => {
    if (!valid || !targets.length) return;
    const ends = new Set(targets.map((t) => t.periodEnd));
    const next = [...list.filter((o) => !ends.has(o.periodEnd)), ...targets.map((t) => ({ periodStart: t.periodStart, periodEnd: t.periodEnd, amount: value, reason: reason.trim() || null }))];
    save(next.sort((a, b) => (a.periodEnd < b.periodEnd ? -1 : 1)));
    setAmount("");
    setReason("");
  };
  return (
    <fieldset className="space-y-3">
      <legend className="mb-1 text-sm font-semibold text-fg">Monthly repayment &amp; interest amounts</legend>
      <p className="text-xs text-subtle">
        Set the interest charged for one instalment, from an instalment onwards, or for every month. On interest-only agreements this is the monthly repayment. Principal is unchanged; accruals post the difference so the ledger matches.
      </p>
      {list.length > 0 && (
        <ul className="space-y-1.5 text-sm">
          {list.map((o) => {
            const inst = instalments.find((i) => i.periodStart === o.periodStart && i.periodEnd === o.periodEnd);
            return (
              <li key={o.periodEnd} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-ink-2 px-3 py-2">
                <span>
                  {inst ? `#${inst.seq} · due ${formatDate(inst.dueDate)}` : <span className="text-gold">Period {formatDate(o.periodStart)} → {formatDate(o.periodEnd)} (no longer matches)</span>}
                  <span className="ml-2 font-semibold tabular-nums">{formatMoney(o.amount, cur)}</span>
                  {inst && <span className="ml-2 text-xs text-subtle">calculated {formatMoney(inst.calculatedInterest, cur)}</span>}
                  {o.reason && <span className="ml-2 text-xs text-muted">— {o.reason}</span>}
                </span>
                <button type="button" className="text-xs text-rose underline" onClick={() => save(list.filter((x) => x.periodEnd !== o.periodEnd))}>
                  Remove
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {list.length > 1 && (
        <button type="button" className="text-xs text-rose underline" onClick={() => save([])}>
          Remove all {list.length} amounts (back to calculated)
        </button>
      )}
      {instalments.length > 0 ? (
        <div className="grid grid-cols-1 items-end gap-3 @xl:grid-cols-2 @3xl:grid-cols-[1.3fr_1.1fr_0.9fr_1.2fr_auto]">
          <label className="flex flex-col gap-1">
            <span className="label">Instalment</span>
            <select className="input" value={seq} onChange={(e) => setSeq(e.target.value)}>
              {instalments.map((i) => (
                <option key={i.seq} value={i.seq}>
                  #{i.seq} · {formatDate(i.dueDate)} · {formatMoney(i.interestDue, cur)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="label">Apply to</span>
            <select className="input" value={scope} onChange={(e) => setScope(e.target.value as "one")}>
              <option value="one">This instalment only</option>
              <option value="from">This and all later instalments</option>
              <option value="all">All instalments</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="label">Amount per instalment</span>
            <input className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={chosen ? chosen.calculatedInterest : ""} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="label">Reason</span>
            <input className="input" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder="e.g. full month charged for first period" />
          </label>
          <button type="button" className="btn-secondary" onClick={add} disabled={!valid || !targets.length}>
            {targets.length > 1 ? `Set for ${targets.length} instalments` : "Set amount"}
          </button>
        </div>
      ) : (
        <p className="text-xs text-subtle">The schedule preview must load before amounts can be set.</p>
      )}
    </fieldset>
  );
}

interface PreviewData {
  totals: Record<string, string>;
  nominal: string;
  effective: string;
  emi: string | null;
  assumptions: string[];
  warnings: string[];
  instalments: { seq: number; periodStart: string; periodEnd: string; calculatedInterest: string; dueDate: string; openingPrincipal: string; principalDue: string; interestDue: string; feesDue: string; totalDue: string; closingPrincipal: string; rate: string; flags: string[] }[];
}

export function TermsBuilder({
  mode,
  action,
  preview,
  initial,
  investors,
  entities,
  hidden,
  submitLabel,
}: {
  mode: "create" | "amend" | "simulate" | "draft";
  action?: Action;
  preview: Action;
  initial?: AgreementTerms | null;
  investors?: { value: string; label: string }[];
  entities?: { value: string; label: string }[];
  hidden?: Record<string, string>;
  submitLabel?: string;
}) {
  const [f, setF] = useState<F>(() => fieldsFromTerms(initial));
  const set = (k: string, v: string) => setF((p) => ({ ...p, [k]: v }));
  const terms = useMemo(() => buildTerms(f), [f]);
  const termsJson = JSON.stringify(terms);
  const [pv, setPv] = useState<{ data?: PreviewData; error?: string; details?: string[] }>({});
  const [pending, start] = useTransition();
  const [showAll, setShowAll] = useState(false);
  const runPreview = () =>
    start(async () => {
      const fd = new FormData();
      fd.set("terms", termsJson);
      const r = await preview({}, fd);
      setPv(r.ok ? { data: r.data?.schedule as PreviewData } : { error: r.error, details: r.details });
    });
  useEffect(() => {
    const t = setTimeout(runPreview, 450);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [termsJson]);

  const cur = f.currency || "INR";
  const fieldsUi = (
    <div className="space-y-6">
      <fieldset className="grid grid-cols-1 gap-4 @md:grid-cols-2 @3xl:grid-cols-4">
        <legend className="mb-2 text-sm font-semibold text-fg">Principal & term</legend>
        <Sel f={f} set={set} k="currency" label="Currency" options={[["INR", "INR"], ["USD", "USD"], ["EUR", "EUR"], ["GBP", "GBP"], ["AED", "AED"], ["SGD", "SGD"]]} />
        <In f={f} set={set} k="principal" label="Principal (gross)" hint="Decimal amount, e.g. 2500000" />
        <In f={f} set={set} k="startDate" label="Start / value date" type="date" />
        <In f={f} set={set} k="maturityDate" label="Maturity date" type="date" />
      </fieldset>
      <fieldset className="grid grid-cols-1 gap-4 @md:grid-cols-2 @3xl:grid-cols-4">
        <legend className="mb-2 text-sm font-semibold text-fg">Interest</legend>
        <Sel f={f} set={set} k="basis" label="Calculation basis" options={Object.entries(BASIS_LABELS)} />
        <Sel f={f} set={set} k="regimeKind" label="Rate regime" options={Object.entries(REGIME_LABELS)} />
        <Sel f={f} set={set} k="dayCount" label="Day count" options={Object.entries(DAY_COUNT_LABELS)} />
        <Sel f={f} set={set} k="accrual" label="Accrual" options={[["daily", "Daily"], ["periodic", "Periodic"]]} />
        {f.regimeKind === "fixed" && (
          <>
            <In f={f} set={set} k="rate" label="Rate (%)" hint="e.g. 12 for 12%" />
            <Sel f={f} set={set} k="ratePeriod" label="Rate quoted per" options={[["annual", "Year"], ["half_yearly", "Half-year"], ["quarterly", "Quarter"], ["monthly", "Month"]]} />
          </>
        )}
        {f.regimeKind === "floating" && (
          <>
            <In f={f} set={set} k="benchmark" label="Benchmark" placeholder="REPO / MCLR / SOFR" />
            <In f={f} set={set} k="spread" label="Spread (%)" />
            <In f={f} set={set} k="floor" label="Floor (%)" />
            <In f={f} set={set} k="cap" label="Cap (%)" />
            <div className="sm:col-span-2 lg:col-span-4">
              <Area f={f} set={set} k="resetsText" label="Benchmark resets" hint="One per line: effective date, benchmark %, source" />
            </div>
          </>
        )}
        {f.regimeKind === "step" && (
          <div className="sm:col-span-2 lg:col-span-4">
            <Area f={f} set={set} k="stepsText" label="Rate steps" hint="One per line: from date, to date (blank = open), rate %" />
          </div>
        )}
        {f.regimeKind === "tiered" && (
          <>
            <Sel f={f} set={set} k="tieredMode" label="Slab mode" options={[["marginal", "Marginal (each slab at its rate)"], ["whole", "Whole balance at slab rate"]]} />
            <div className="sm:col-span-2 lg:col-span-3">
              <Area f={f} set={set} k="slabsText" label="Slabs" hint="One per line: upper bound (inclusive; blank for last), rate %" />
            </div>
          </>
        )}
        {f.regimeKind === "custom" && (
          <div className="sm:col-span-2 lg:col-span-4">
            <Area f={f} set={set} k="customText" label="Date-wise rates" hint="One per line: from date, rate %" />
          </div>
        )}
        {f.basis === "compound" && <Sel f={f} set={set} k="compounding" label="Compounding" options={[["daily", "Daily"], ["monthly", "Monthly"], ["quarterly", "Quarterly"], ["half_yearly", "Half-yearly"], ["annual", "Annual"]]} />}
        <Sel f={f} set={set} k="interestPayment" label="Interest paid" options={[["periodic", "With each instalment"], ["deferred", "Deferred to maturity"], ["capitalise", "Capitalised each period"]]} />
        <In f={f} set={set} k="upfrontDiscount" label="Upfront discount" hint="Discounted loans: deducted on receipt" />
        <Sel f={f} set={set} k="overdueKind" label="Default / overdue" options={[["none", "None"], ["rate", "Additional rate"], ["charge", "Fixed charge"]]} />
        {f.overdueKind === "rate" && <In f={f} set={set} k="overdueRate" label="Default rate (% p.a.)" />}
        {f.overdueKind === "charge" && <In f={f} set={set} k="overdueAmount" label="Late charge amount" />}
        {f.overdueKind !== "none" && <In f={f} set={set} k="overdueGrace" label="Grace days" type="number" />}
      </fieldset>
      <fieldset className="grid grid-cols-1 gap-4 @md:grid-cols-2 @3xl:grid-cols-4">
        <legend className="mb-2 text-sm font-semibold text-fg">Repayment</legend>
        <Sel f={f} set={set} k="pattern" label="Pattern" options={Object.entries(PATTERN_LABELS)} />
        <Sel f={f} set={set} k="frequency" label="Frequency" options={[["weekly", "Weekly"], ["monthly", "Monthly"], ["quarterly", "Quarterly"], ["half_yearly", "Half-yearly"], ["annual", "Annual"]]} />
        <In f={f} set={set} k="firstDueDate" label="First due date" type="date" hint="Defaults to one period after start" />
        <Sel f={f} set={set} k="businessDay" label="Business-day rule" options={[["none", "No adjustment"], ["following", "Following"], ["modified_following", "Modified following"], ["preceding", "Preceding"]]} />
        {f.pattern === "balloon" && <In f={f} set={set} k="balloonAmount" label="Balloon amount" />}
        {f.pattern === "custom" && (
          <div className="sm:col-span-2 lg:col-span-4">
            <Area f={f} set={set} k="customPrincipalText" label="Custom principal instalments" hint="One per line: due date, principal amount (must total the principal)" />
          </div>
        )}
        <Sel f={f} set={set} k="endOfMonth" label="End-of-month roll" options={[["false", "No"], ["true", "Yes"]]} />
        <In f={f} set={set} k="morMonths" label="Moratorium (months)" type="number" />
        {Number(f.morMonths || 0) > 0 && (
          <>
            <Sel f={f} set={set} k="morType" label="Moratorium on" options={[["principal", "Principal"], ["interest", "Interest"], ["both", "Principal and interest"]]} />
            <Sel f={f} set={set} k="morTreatment" label="Moratorium interest" options={[["accrue", "Accrues, paid after"], ["waive", "Waived"], ["capitalise", "Capitalised"]]} />
          </>
        )}
        <Sel f={f} set={set} k="allocation" label="Allocation order" options={[["fees,penalty,interest,principal", "Fees → penalty → interest → principal"], ["penalty,fees,interest,principal", "Penalty → fees → interest → principal"], ["interest,principal,fees,penalty", "Interest → principal → fees → penalty"], ["principal,interest,fees,penalty", "Principal → interest → fees → penalty"]]} />
        <In f={f} set={set} k="graceDays" label="Payment window (days after due date)" type="number" hint="E.g. due on the 3rd with 2 days = payable 3rd–5th; overdue after that." />
        <div className="sm:col-span-2">
          <Area f={f} set={set} k="tranchesText" label="Planned tranches (optional)" hint="date, amount, reference — blank = full principal on start date" rows={2} />
        </div>
        <div className="sm:col-span-2">
          <Area f={f} set={set} k="feesText" label="Fees & charges (optional)" hint="name, amount, due date" rows={2} />
        </div>
        <Sel f={f} set={set} k="prepayAllowed" label="Prepayment allowed" options={[["true", "Yes"], ["false", "No"]]} />
        <In f={f} set={set} k="lockIn" label="Lock-in (months)" type="number" />
        <In f={f} set={set} k="prepayPenalty" label="Prepayment charge (%)" />
        <div className="sm:col-span-2 lg:col-span-4">
          <In f={f} set={set} k="collateral" label="Collateral / security" />
        </div>
        <div className="sm:col-span-2 lg:col-span-4">
          <Area f={f} set={set} k="customRules" label="Contractual custom rules (descriptive)" hint="Recorded with the agreement; formulas are never executed." rows={2} />
        </div>
      </fieldset>
      {mode !== "simulate" && <OverridesEditor f={f} set={set} instalments={pv.data?.instalments ?? []} cur={cur} />}
    </div>
  );

  const previewUi = (
    <div className="card p-5" aria-live="polite">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <Calculator size={16} className="text-cyan" aria-hidden /> {mode === "simulate" ? "Simulation (non-posting)" : "Projected schedule"}
        </h3>
        {pending && <Loader2 size={16} className="animate-spin text-muted" aria-label="Recalculating" />}
      </div>
      {pv.error && (
        <div role="alert" className="rounded-lg border border-rose/40 bg-rose/10 p-3 text-sm">
          <p className="font-semibold">{pv.error}</p>
          <ul className="mt-1 list-disc pl-4 text-xs text-muted">{pv.details?.map((d) => <li key={d}>{d}</li>)}</ul>
        </div>
      )}
      {pv.data && !pv.error && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 text-sm @2xl:grid-cols-4">
            {[
              ["Gross principal", formatMoney(pv.data.totals.grossPrincipal, cur)],
              ["Net cash advanced", formatMoney(pv.data.totals.netCashAdvanced, cur)],
              ["Total interest", formatMoney(pv.data.totals.interest, cur)],
              ["Total payable", formatMoney(pv.data.totals.total, cur)],
              ["Nominal rate", formatRate(pv.data.nominal)],
              ["Effective annual rate", formatRate(pv.data.effective)],
              ["Instalment (EMI)", pv.data.emi ? formatMoney(pv.data.emi, cur) : "—"],
              ["Instalments", String(pv.data.instalments.length)],
            ].map(([k, v]) => (
              <div key={k} className="rounded-lg bg-ink-2 p-3">
                <p className="label">{k}</p>
                <p className="mt-1 font-semibold tabular-nums">{v}</p>
              </div>
            ))}
          </div>
          {pv.data.warnings.length > 0 && <p className="text-xs text-gold">{pv.data.warnings.join(" ")}</p>}
          <div className="table-wrap max-h-96">
            <table className="data-table text-xs">
              <thead>
                <tr>
                  <th>#</th>
                  <th>{Number(f.graceDays || 0) > 0 ? "Pay between" : "Due"}</th>
                  <th className="text-right">Opening</th>
                  <th className="text-right">Principal</th>
                  <th className="text-right">Interest</th>
                  <th className="text-right">Total</th>
                  <th className="text-right">Closing</th>
                </tr>
              </thead>
              <tbody>
                {(showAll ? pv.data.instalments : pv.data.instalments.slice(0, 24)).map((i) => (
                  <tr key={i.seq}>
                    <td>{i.seq}</td>
                    <td className="whitespace-nowrap">
                      {formatDate(i.dueDate)}
                      {Number(f.graceDays || 0) > 0 && <> – {formatDate(addDays(i.dueDate, Number(f.graceDays)))}</>}
                      {i.flags.includes("principal_moratorium") && <span className="ml-1 text-gold">(moratorium)</span>}
                    </td>
                    <td className="num">{formatMoney(i.openingPrincipal, cur, { symbol: false })}</td>
                    <td className="num">{formatMoney(i.principalDue, cur, { symbol: false })}</td>
                    <td className="num">
                      {formatMoney(i.interestDue, cur, { symbol: false })}
                      {i.flags.includes("interest_overridden") && <span className="ml-1 text-gold" title={`Calculated ${formatMoney(i.calculatedInterest, cur)}`}>(edited)</span>}
                    </td>
                    <td className="num font-semibold text-fg">{formatMoney(i.totalDue, cur, { symbol: false })}</td>
                    <td className="num">{formatMoney(i.closingPrincipal, cur, { symbol: false })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {pv.data.instalments.length > 24 && (
            <button type="button" className="text-xs text-cyan underline" onClick={() => setShowAll((s) => !s)}>
              {showAll ? "Show fewer" : `Show all ${pv.data.instalments.length} instalments`}
            </button>
          )}
          <details className="text-xs text-muted">
            <summary className="cursor-pointer text-fg-2">Assumptions & methodology</summary>
            <ul className="mt-2 list-disc space-y-1 pl-4">{pv.data.assumptions.map((a) => <li key={a}>{a}</li>)}</ul>
          </details>
        </div>
      )}
    </div>
  );

  if (mode === "simulate" || !action) {
    return (
      <div className="grid gap-6 xl:grid-cols-[1.1fr_1fr]">
        <div className="card @container p-5">{fieldsUi}</div>
        <div className="xl:sticky xl:top-20 xl:self-start">{previewUi}</div>
      </div>
    );
  }

  return (
    <div className="grid gap-6 xl:grid-cols-[1.1fr_1fr]">
      <div className="card @container p-5">
        <ActionForm action={action} submitLabel={submitLabel ?? "Submit"} review reviewNote="Financial terms are validated again on the server and require checker approval before they take effect.">
          {hidden && Object.entries(hidden).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
          <input type="hidden" name="terms" value={termsJson} />
          <input type="hidden" name="review_principal" data-label="Principal" value={formatMoney(terms.principal || "0", cur)} />
          <input type="hidden" name="review_term" data-label="Term" value={`${formatDate(terms.startDate)} → ${formatDate(terms.maturityDate)}`} />
          <input type="hidden" name="review_interest" data-label="Interest" value={`${BASIS_LABELS[terms.interest.basis]}, ${REGIME_LABELS[terms.interest.regime.kind]}${pv.data ? `, nominal ${formatRate(pv.data.nominal)}, effective ${formatRate(pv.data.effective)}` : ""}`} />
          <input type="hidden" name="review_repayment" data-label="Repayment" value={`${PATTERN_LABELS[terms.repayment.pattern]}, ${terms.repayment.frequency.replace("_", "-")}`} />
          {pv.data && <input type="hidden" name="review_total" data-label="Projected total interest" value={formatMoney(pv.data.totals.interest, cur)} />}
          {(mode === "create" || mode === "draft") && investors && entities && (
            <div className="grid grid-cols-1 gap-4 @xl:grid-cols-3">
              <SelectField label="Investor" name="investorId" required options={investors} defaultValue={hidden?.investorId} />
              <SelectField label="Borrowing entity" name="entityId" required options={entities} />
              <label className="flex flex-col gap-1">
                <span className="label" data-label-text>
                  Purpose
                </span>
                <input name="purpose" className="input" data-label="Purpose" maxLength={500} />
              </label>
            </div>
          )}
          {mode === "amend" && (
            <div className="grid grid-cols-1 gap-4 @xl:grid-cols-3">
              <SelectField label="Change type" name="changeKind" required defaultValue="rate_revision" options={[{ value: "rate_revision", label: "Rate revision" }, { value: "extension", label: "Tenure extension" }, { value: "renewal", label: "Renewal" }, { value: "restructure", label: "Restructure" }, { value: "amendment", label: "Other amendment" }]} />
              <label className="flex flex-col gap-1">
                <span className="label" data-label-text>
                  Effective from
                </span>
                <input type="date" name="effectiveFrom" required className="input" data-label="Effective from" defaultValue={new Date().toISOString().slice(0, 10)} />
              </label>
              <label className="flex flex-col gap-1 sm:col-span-1">
                <span className="label" data-label-text>
                  Reason
                </span>
                <input name="reason" required minLength={5} className="input" data-label="Reason" />
              </label>
            </div>
          )}
          <div className={clsx("border-t border-line-soft pt-4")}>{fieldsUi}</div>
        </ActionForm>
      </div>
      <div className="xl:sticky xl:top-20 xl:self-start">{previewUi}</div>
    </div>
  );
}
