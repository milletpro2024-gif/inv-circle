/**
 * Investor statements derived directly from posted journal lines, so balances,
 * receipts and ledger totals always reconcile. Opening balance + movements =
 * closing balance, and closing equals the ledger balance as of the end date.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import type { Executor } from "@/db/client";
import { fundingAgreements, investors } from "@/db/schema";
import { addDays, financialYear, formatDate, today, type BizDate } from "@/domain/dates";
import { D, dec, formatMoney, sum, type Dec } from "@/domain/money";
import { CATEGORY_LABELS } from "./ledger";
import { invalid, forbidden } from "./errors";
import { rows } from "./ids";
import { type Actor, assertAgreementAccess, assertInvestorAccess, membershipFor, requirePermission } from "./rbac";
import type { Column, Row } from "./exporters";

export interface StatementLine {
  date: string;
  entryNo: number;
  agreementCode: string | null;
  category: string;
  description: string;
  reference: string | null;
  principal: string;
  interest: string;
  charges: string;
  credit: string;
  debit: string;
  cashPaid: string;
  taxWithheld: string;
  balance: string;
}

export interface Statement {
  investor: { id: string; code: string; legalName: string };
  agreement: { id: string; code: string } | null;
  currency: string;
  from: BizDate;
  to: BizDate;
  generatedAt: string;
  opening: { principal: string; interest: string; charges: string; total: string };
  closing: { principal: string; interest: string; charges: string; total: string };
  totals: { capitalReceived: string; interestAccrued: string; interestPaid: string; principalRepaid: string; chargesAccrued: string; cashPaid: string; taxWithheld: string; waived: string };
  lines: StatementLine[];
  reconciled: boolean;
}

export async function buildStatement(db: Executor, actor: Actor, input: { investorId: string; agreementId?: string | null; from: BizDate; to: BizDate; currency?: string }): Promise<Statement> {
  requirePermission(actor, "statements.view");
  await assertInvestorAccess(db, actor, input.investorId);
  if (actor.role === "user" && !membershipFor(actor, input.investorId)?.canViewStatements) throw forbidden("Your membership does not include statements.");
  if (input.to < input.from) throw invalid("End date must be on or after the start date.");
  let agreement: { id: string; code: string; currency: string } | null = null;
  if (input.agreementId) {
    const a = await assertAgreementAccess(db, actor, input.agreementId);
    if (a.investorId !== input.investorId) throw invalid("Agreement does not belong to this investor.");
    agreement = { id: a.id, code: a.code, currency: a.currency };
  }
  const [inv] = await db.select({ id: investors.id, code: investors.code, legalName: investors.legalName, cur: investors.defaultCurrency }).from(investors).where(eq(investors.id, input.investorId));
  const currency = agreement?.currency ?? input.currency ?? inv.cur;
  const scope = agreement ? sql`l.agreement_id = ${agreement.id}` : sql`l.investor_id = ${input.investorId} and l.currency = ${currency}`;
  const opening = rows<{ account_code: string; bal: string }>(
    await db.execute(sql`
      select l.account_code, coalesce(sum(l.credit - l.debit),0)::text as bal
      from journal_lines l join journal_entries e on e.id = l.entry_id
      where ${scope} and e.effective_date < ${input.from} and l.account_code in ('2000','2100','2150','2160')
      group by l.account_code`),
  );
  const ob = (codes: string[]) => sum(opening.filter((o) => codes.includes(o.account_code)).map((o) => o.bal));
  const op = { principal: ob(["2000"]), interest: ob(["2100"]), charges: ob(["2150", "2160"]) };
  const movements = rows<{ entry_id: string; entry_no: number; effective_date: string; category: string; description: string; reference: string | null; agreement_code: string | null; p: string; i: string; c: string; cash: string; tds: string; reversal_of_category: string | null }>(
    await db.execute(sql`
      select e.id as entry_id, e.entry_no, e.effective_date::text as effective_date, e.category, e.description, e.reference, a.code as agreement_code,
        coalesce(sum(case when l.account_code = '2000' then l.credit - l.debit end),0)::text as p,
        coalesce(sum(case when l.account_code = '2100' then l.credit - l.debit end),0)::text as i,
        coalesce(sum(case when l.account_code in ('2150','2160') then l.credit - l.debit end),0)::text as c,
        coalesce(sum(case when l.account_code = '1000' then l.credit - l.debit end),0)::text as cash,
        coalesce(sum(case when l.account_code = '2200' then l.credit - l.debit end),0)::text as tds,
        (select o.category from journal_entries o where o.id = e.reversal_of_id) as reversal_of_category
      from journal_lines l join journal_entries e on e.id = l.entry_id
      left join funding_agreements a on a.id = e.agreement_id
      where ${scope} and e.effective_date between ${input.from} and ${input.to}
      group by e.id, e.entry_no, e.effective_date, e.category, e.description, e.reference, a.code, e.reversal_of_id
      order by e.effective_date, e.entry_no`),
  );
  let running = op.principal.plus(op.interest).plus(op.charges);
  const lines: StatementLine[] = [];
  const totals = { capitalReceived: new D(0), interestAccrued: new D(0), interestPaid: new D(0), principalRepaid: new D(0), chargesAccrued: new D(0), cashPaid: new D(0), taxWithheld: new D(0), waived: new D(0) };
  for (const m of movements) {
    const p = dec(m.p);
    const i = dec(m.i);
    const c = dec(m.c);
    const net = p.plus(i).plus(c);
    if (p.isZero() && i.isZero() && c.isZero() && dec(m.cash).isZero()) continue;
    running = running.plus(net);
    const cat = m.category;
    if (cat === "capital_receipt") totals.capitalReceived = totals.capitalReceived.plus(p);
    if (cat === "interest_accrual") totals.interestAccrued = totals.interestAccrued.plus(i);
    if (cat === "penalty_accrual" || cat === "fee_charge") totals.chargesAccrued = totals.chargesAccrued.plus(c);
    if (cat === "repayment") {
      totals.interestPaid = totals.interestPaid.plus(i.neg());
      totals.principalRepaid = totals.principalRepaid.plus(p.neg());
      totals.cashPaid = totals.cashPaid.plus(m.cash);
      totals.taxWithheld = totals.taxWithheld.plus(m.tds);
    }
    if (cat === "reversal" && m.reversal_of_category === "repayment") {
      totals.interestPaid = totals.interestPaid.minus(i);
      totals.principalRepaid = totals.principalRepaid.minus(p);
      totals.cashPaid = totals.cashPaid.plus(m.cash);
      totals.taxWithheld = totals.taxWithheld.plus(m.tds);
    }
    if (cat === "waiver") totals.waived = totals.waived.plus(net.neg());
    lines.push({
      date: m.effective_date,
      entryNo: Number(m.entry_no),
      agreementCode: m.agreement_code,
      category: CATEGORY_LABELS[cat] ?? cat,
      description: m.description,
      reference: m.reference,
      principal: p.toFixed(2),
      interest: i.toFixed(2),
      charges: c.toFixed(2),
      credit: net.gt(0) ? net.toFixed(2) : "0.00",
      debit: net.lt(0) ? net.neg().toFixed(2) : "0.00",
      cashPaid: cat === "repayment" || m.reversal_of_category === "repayment" ? dec(m.cash).toFixed(2) : "0.00",
      taxWithheld: cat === "repayment" || m.reversal_of_category === "repayment" ? dec(m.tds).toFixed(2) : "0.00",
      balance: running.toFixed(2),
    });
  }
  const cl = {
    principal: op.principal.plus(sum(lines.map((l) => l.principal))),
    interest: op.interest.plus(sum(lines.map((l) => l.interest))),
    charges: op.charges.plus(sum(lines.map((l) => l.charges))),
  };
  // Independent check against the ledger as of the end date.
  const ledgerClose = rows<{ bal: string }>(
    await db.execute(sql`select coalesce(sum(l.credit - l.debit),0)::text as bal from journal_lines l join journal_entries e on e.id = l.entry_id
      where ${scope} and e.effective_date <= ${input.to} and l.account_code in ('2000','2100','2150','2160')`),
  )[0].bal;
  const closingTotal = cl.principal.plus(cl.interest).plus(cl.charges);
  const fx = (d: Dec) => d.toFixed(2);
  return {
    investor: { id: inv.id, code: inv.code, legalName: inv.legalName },
    agreement: agreement ? { id: agreement.id, code: agreement.code } : null,
    currency,
    from: input.from,
    to: input.to,
    generatedAt: new Date().toISOString(),
    opening: { principal: fx(op.principal), interest: fx(op.interest), charges: fx(op.charges), total: fx(op.principal.plus(op.interest).plus(op.charges)) },
    closing: { principal: fx(cl.principal), interest: fx(cl.interest), charges: fx(cl.charges), total: fx(closingTotal) },
    totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, v.toFixed(2)])) as Statement["totals"],
    lines,
    reconciled: closingTotal.eq(ledgerClose),
  };
}

export const STATEMENT_COLUMNS: (Column & { width: number })[] = [
  { key: "date", label: "Date", width: 62 },
  { key: "entryNo", label: "Ref #", width: 40 },
  { key: "agreementCode", label: "Agreement", width: 70 },
  { key: "category", label: "Type", width: 90 },
  { key: "description", label: "Description", width: 220 },
  { key: "credit", label: "Credit", numeric: true, width: 80 },
  { key: "debit", label: "Debit", numeric: true, width: 80 },
  { key: "cashPaid", label: "Cash paid", numeric: true, width: 75 },
  { key: "taxWithheld", label: "Tax withheld", numeric: true, width: 70 },
  { key: "balance", label: "Balance", numeric: true, width: 90 },
];

export function statementRows(s: Statement, display = false): Row[] {
  const fmt = (v: string) => (display ? formatMoney(v, s.currency, { symbol: false }) : v);
  return [
    { date: display ? formatDate(s.from) : s.from, entryNo: "", agreementCode: "", category: "Opening balance", description: "Balance brought forward", credit: "", debit: "", cashPaid: "", taxWithheld: "", balance: fmt(s.opening.total) },
    ...s.lines.map((l) => ({
      date: display ? formatDate(l.date) : l.date,
      entryNo: l.entryNo,
      agreementCode: l.agreementCode ?? "",
      category: l.category,
      description: l.description,
      credit: dec(l.credit).isZero() ? "" : fmt(l.credit),
      debit: dec(l.debit).isZero() ? "" : fmt(l.debit),
      cashPaid: dec(l.cashPaid).isZero() ? "" : fmt(dec(l.cashPaid).abs().toFixed(2)),
      taxWithheld: dec(l.taxWithheld).isZero() ? "" : fmt(dec(l.taxWithheld).abs().toFixed(2)),
      balance: fmt(l.balance),
    })),
    { date: display ? formatDate(s.to) : s.to, entryNo: "", agreementCode: "", category: "Closing balance", description: "Principal + interest + charges payable", credit: "", debit: "", cashPaid: "", taxWithheld: "", balance: fmt(s.closing.total) },
  ];
}

export function statementPreamble(s: Statement): string[] {
  return [
    `Investors Circle — Statement of account`,
    `Investor: ${s.investor.legalName} (${s.investor.code})${s.agreement ? ` · Agreement ${s.agreement.code}` : " · Consolidated"}`,
    `Period: ${formatDate(s.from)} to ${formatDate(s.to)} · Currency: ${s.currency} · Generated: ${new Date(s.generatedAt).toISOString()}`,
    `Amounts reflect posted, verified ledger entries only. Reconciled to ledger: ${s.reconciled ? "yes" : "NO — contact support"}.`,
  ];
}

export function defaultPeriod(kind: "fy" | "last_fy" | "ytd" | "all" = "fy", startHint?: BizDate) {
  const t = today();
  const fy = financialYear(t);
  if (kind === "last_fy") {
    const prev = financialYear(addDays(fy.start, -1));
    return { from: prev.start, to: prev.end };
  }
  if (kind === "all") return { from: startHint ?? "2000-01-01", to: t };
  return { from: fy.start, to: t };
}

export async function agreementsForInvestor(db: Executor, investorId: string) {
  return db.select({ id: fundingAgreements.id, code: fundingAgreements.code, currency: fundingAgreements.currency, startDate: fundingAgreements.startDate }).from(fundingAgreements).where(and(eq(fundingAgreements.investorId, investorId), sql`${fundingAgreements.status} not in ('draft','pending_approval','cancelled')`)).orderBy(asc(fundingAgreements.code));
}
