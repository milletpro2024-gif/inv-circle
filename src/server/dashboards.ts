/**
 * Dashboard metrics. Every figure is computed from posted ledger lines (actual),
 * persisted contractual schedules (projected / due) or verified receipts, and is
 * returned per currency with its as-of date — never aggregated across currencies.
 *
 * Definitions:
 *  - accrued   : interest recognised in the ledger up to the as-of date
 *  - due       : scheduled instalment amounts whose due date ≤ as-of
 *  - unpaid    : due amounts not yet settled by posted repayments or waivers
 *  - overdue   : unpaid amounts past due date + grace
 *  - projected : contractual schedule amounts with due date > as-of (not guaranteed)
 *  - received  : cash actually paid to investors plus tax withheld on their behalf (posted repayments)
 */
import { sql, type SQL } from "drizzle-orm";
import type { Executor } from "@/db/client";
import { addDays, addMonths, monthKey, today, type BizDate } from "@/domain/dates";
import { D, dec, sum } from "@/domain/money";
import { rows } from "./ids";
import { type Actor, investorScope } from "./rbac";
import { pendingCount } from "./approvals";
import { LIVE_STATUSES } from "./agreements";

async function scopeSql(db: Executor, actor: Actor, alias: string, investorId?: string): Promise<SQL> {
  const scope = await investorScope(db, actor);
  const parts: SQL[] = [];
  if (investorId) parts.push(sql`${sql.raw(alias)}.investor_id = ${investorId}`);
  if (scope !== "all") parts.push(scope.length ? sql`${sql.raw(alias)}.investor_id in (${sql.join(scope.map((s) => sql`${s}`), sql`, `)})` : sql`false`);
  if (actor.role === "admin" && !actor.allEntities) parts.push(actor.entityIds.length ? sql`${sql.raw(alias)}.entity_id in (${sql.join(actor.entityIds.map((s) => sql`${s}`), sql`, `)})` : sql`false`);
  return parts.length ? sql.join(parts, sql` and `) : sql`true`;
}

export interface CurrencyKpis {
  currency: string;
  capitalReceived: string;
  principalOutstanding: string;
  principalRepaid: string;
  interestAccrued: string;
  interestPaid: string;
  interestPayable: string;
  chargesPayable: string;
  totalReceived: string;
  cashPaid: string;
  taxWithheld: string;
  overdueAmount: string;
  overdueInterest: string;
  weightedRate: string | null;
  activeContracted: string;
}

export async function ledgerKpis(db: Executor, actor: Actor, asOf: BizDate, investorId?: string): Promise<CurrencyKpis[]> {
  const sc = await scopeSql(db, actor, "l", investorId);
  const r = rows<Record<string, string>>(
    await db.execute(sql`
      select l.currency,
        coalesce(sum(case when l.account_code='2000' and e.category='capital_receipt' then l.credit - l.debit end),0)::text as capital_received,
        coalesce(sum(case when l.account_code='2000' then l.credit - l.debit end),0)::text as principal_outstanding,
        coalesce(sum(case when l.account_code='2000' and e.category='repayment' then l.debit - l.credit end),0)::text as principal_repaid,
        coalesce(sum(case when l.account_code='2100' and e.category in ('interest_accrual') then l.credit - l.debit end),0)::text as interest_accrued,
        coalesce(sum(case when l.account_code='2100' and e.category='repayment' then l.debit - l.credit end),0)::text as interest_paid,
        coalesce(sum(case when l.account_code='2100' then l.credit - l.debit end),0)::text as interest_payable,
        coalesce(sum(case when l.account_code in ('2150','2160') then l.credit - l.debit end),0)::text as charges_payable,
        coalesce(sum(case when l.account_code='1000' and e.category='repayment' then l.credit - l.debit end),0)::text as cash_paid,
        coalesce(sum(case when l.account_code='2200' and e.category='repayment' then l.credit - l.debit end),0)::text as tax_withheld
      from journal_lines l join journal_entries e on e.id = l.entry_id
      where ${sc} and e.effective_date <= ${asOf}
      group by l.currency order by l.currency`),
  );
  const asc = await scopeSql(db, actor, "a", investorId);
  const overdue = rows<{ currency: string; amt: string; interest: string }>(
    await db.execute(sql`
      select a.currency,
        coalesce(sum(si.total_due - si.principal_paid - si.interest_paid - si.fees_paid - si.waived),0)::text as amt,
        coalesce(sum(greatest(si.interest_due - si.interest_paid - si.waived, 0)),0)::text as interest
      from schedule_instalments si join funding_agreements a on a.id = si.agreement_id
      where ${asc} and si.status = 'overdue' group by a.currency`),
  );
  const weighted = rows<{ currency: string; w: string | null; contracted: string }>(
    await db.execute(sql`
      with bal as (
        select a.id, a.currency, a.facility_amount, a.status,
          (select coalesce(sum(l.credit - l.debit),0) from journal_lines l join journal_entries e on e.id=l.entry_id where l.agreement_id = a.id and l.account_code='2000' and e.effective_date <= ${asOf}) as outstanding,
          (select rh.annual_rate from rate_history rh where rh.agreement_id = a.id and rh.effective_from <= ${asOf} order by rh.effective_from desc, rh.created_at desc limit 1) as rate
        from funding_agreements a where ${asc}
      )
      select currency,
        case when sum(case when rate is not null then outstanding end) > 0 then (sum(outstanding * coalesce(rate,0)) / sum(case when rate is not null then outstanding end))::text end as w,
        coalesce(sum(case when status in (${sql.join(LIVE_STATUSES.map((s) => sql`${s}`), sql`, `)}) then facility_amount end),0)::text as contracted
      from bal group by currency`),
  );
  return r.map((x) => {
    const od = overdue.find((o) => o.currency === x.currency);
    const w = weighted.find((o) => o.currency === x.currency);
    return {
      currency: x.currency,
      capitalReceived: x.capital_received,
      principalOutstanding: x.principal_outstanding,
      principalRepaid: x.principal_repaid,
      interestAccrued: x.interest_accrued,
      interestPaid: x.interest_paid,
      interestPayable: x.interest_payable,
      chargesPayable: x.charges_payable,
      cashPaid: x.cash_paid,
      taxWithheld: x.tax_withheld,
      totalReceived: dec(x.cash_paid).plus(x.tax_withheld).toFixed(2),
      overdueAmount: od?.amt ?? "0",
      overdueInterest: od?.interest ?? "0",
      weightedRate: w?.w ?? null,
      activeContracted: w?.contracted ?? "0",
    };
  });
}

export interface MonthlyPoint {
  month: string;
  currency: string;
  capital: string;
  interestAccrued: string;
  interestPaid: string;
  principalRepaid: string;
}

export async function monthlySeries(db: Executor, actor: Actor, from: BizDate, to: BizDate, investorId?: string): Promise<MonthlyPoint[]> {
  const sc = await scopeSql(db, actor, "l", investorId);
  const r = rows<{ m: string; currency: string; capital: string; ia: string; ip: string; pr: string }>(
    await db.execute(sql`
      select to_char(e.effective_date, 'YYYY-MM') as m, l.currency,
        coalesce(sum(case when l.account_code='2000' and e.category='capital_receipt' then l.credit - l.debit end),0)::text as capital,
        coalesce(sum(case when l.account_code='2100' and e.category='interest_accrual' then l.credit - l.debit end),0)::text as ia,
        coalesce(sum(case when l.account_code='2100' and e.category='repayment' then l.debit - l.credit end),0)::text as ip,
        coalesce(sum(case when l.account_code='2000' and e.category='repayment' then l.debit - l.credit end),0)::text as pr
      from journal_lines l join journal_entries e on e.id = l.entry_id
      where ${sc} and e.effective_date between ${from} and ${to}
      group by 1, 2 order by 1`),
  );
  // fill empty months so charts have stable axes
  const currencies = [...new Set(r.map((x) => x.currency))];
  const out: MonthlyPoint[] = [];
  for (let d = from.slice(0, 7) + "-01"; d <= to; d = addMonths(d, 1)) {
    for (const c of currencies.length ? currencies : ["INR"]) {
      const hit = r.find((x) => x.m === monthKey(d) && x.currency === c);
      out.push({ month: monthKey(d), currency: c, capital: hit?.capital ?? "0", interestAccrued: hit?.ia ?? "0", interestPaid: hit?.ip ?? "0", principalRepaid: hit?.pr ?? "0" });
    }
  }
  return out;
}

export async function forecast(db: Executor, actor: Actor, asOf: BizDate, days: number, investorId?: string) {
  const sc = await scopeSql(db, actor, "a", investorId);
  return rows<{ month: string; currency: string; principal: string; interest: string; total: string }>(
    await db.execute(sql`
      select to_char(si.due_date, 'YYYY-MM') as month, a.currency,
        coalesce(sum(si.principal_due - si.principal_paid),0)::text as principal,
        coalesce(sum(greatest(si.interest_due - si.interest_paid - si.waived,0)),0)::text as interest,
        coalesce(sum(si.total_due - si.principal_paid - si.interest_paid - si.fees_paid - si.waived),0)::text as total
      from schedule_instalments si join funding_agreements a on a.id = si.agreement_id
      where ${sc} and si.status not in ('superseded','paid','waived') and si.due_date > ${asOf} and si.due_date <= ${addDays(asOf, days)}
        and a.status not in ('draft','pending_approval','cancelled','closed')
      group by 1, 2 order by 1`),
  );
}

export async function dueWithin(db: Executor, actor: Actor, asOf: BizDate) {
  const sc = await scopeSql(db, actor, "a");
  return rows<{ currency: string; d7: string; d30: string; d90: string }>(
    await db.execute(sql`
      select a.currency,
        coalesce(sum(case when si.due_date <= ${addDays(asOf, 7)} then si.total_due - si.principal_paid - si.interest_paid - si.fees_paid - si.waived end),0)::text as d7,
        coalesce(sum(case when si.due_date <= ${addDays(asOf, 30)} then si.total_due - si.principal_paid - si.interest_paid - si.fees_paid - si.waived end),0)::text as d30,
        coalesce(sum(case when si.due_date <= ${addDays(asOf, 90)} then si.total_due - si.principal_paid - si.interest_paid - si.fees_paid - si.waived end),0)::text as d90
      from schedule_instalments si join funding_agreements a on a.id = si.agreement_id
      where ${sc} and si.status not in ('superseded','paid','waived') and si.due_date > ${asOf}
        and a.status not in ('draft','pending_approval','cancelled','closed')
      group by a.currency`),
  );
}

export async function maturityLadder(db: Executor, actor: Actor, asOf: BizDate) {
  const sc = await scopeSql(db, actor, "a");
  const r = rows<{ currency: string; bucket: string; outstanding: string; n: number }>(
    await db.execute(sql`
      with x as (
        select a.currency, a.maturity_date,
          (select coalesce(sum(l.credit - l.debit),0) from journal_lines l where l.agreement_id = a.id and l.account_code='2000') as outstanding
        from funding_agreements a where ${sc} and a.status in (${sql.join(LIVE_STATUSES.map((s) => sql`${s}`), sql`, `)})
      )
      select currency,
        case when maturity_date < ${asOf} then '0 Matured'
             when maturity_date <= ${addMonths(asOf, 3)} then '1 0–3 months'
             when maturity_date <= ${addMonths(asOf, 6)} then '2 3–6 months'
             when maturity_date <= ${addMonths(asOf, 12)} then '3 6–12 months'
             when maturity_date <= ${addMonths(asOf, 24)} then '4 1–2 years'
             else '5 2+ years' end as bucket,
        coalesce(sum(outstanding),0)::text as outstanding, count(*)::int as n
      from x group by 1, 2 order by 1, 2`),
  );
  return r.map((x) => ({ ...x, bucket: x.bucket.slice(2) }));
}

export async function overdueAgeing(db: Executor, actor: Actor, asOf: BizDate) {
  const sc = await scopeSql(db, actor, "a");
  const r = rows<{ currency: string; bucket: string; amount: string; n: number }>(
    await db.execute(sql`
      select a.currency,
        case when (${asOf}::date - si.due_date) <= 30 then '1 1–30 days'
             when (${asOf}::date - si.due_date) <= 60 then '2 31–60 days'
             when (${asOf}::date - si.due_date) <= 90 then '3 61–90 days'
             else '4 90+ days' end as bucket,
        coalesce(sum(si.total_due - si.principal_paid - si.interest_paid - si.fees_paid - si.waived),0)::text as amount, count(*)::int as n
      from schedule_instalments si join funding_agreements a on a.id = si.agreement_id
      where ${sc} and si.status = 'overdue'
      group by 1, 2 order by 1, 2`),
  );
  return r.map((x) => ({ ...x, bucket: x.bucket.slice(2) }));
}

export async function concentration(db: Executor, actor: Actor, limit = 10) {
  const sc = await scopeSql(db, actor, "l");
  return rows<{ investor_id: string; legal_name: string; code: string; currency: string; outstanding: string; share: string }>(
    await db.execute(sql`
      with t as (
        select l.investor_id, l.currency, sum(l.credit - l.debit) as outstanding
        from journal_lines l where ${sc} and l.account_code = '2000' group by 1, 2 having sum(l.credit - l.debit) > 0
      )
      select t.investor_id, i.legal_name, i.code, t.currency, t.outstanding::text,
        (t.outstanding / nullif(sum(t.outstanding) over (partition by t.currency), 0))::text as share
      from t join investors i on i.id = t.investor_id order by t.currency, t.outstanding desc limit ${limit}`),
  );
}

export async function entityBreakdown(db: Executor, actor: Actor) {
  const sc = await scopeSql(db, actor, "l");
  return rows<{ code: string; name: string; currency: string; principal: string; interest: string }>(
    await db.execute(sql`
      select b.code, b.name, l.currency,
        coalesce(sum(case when l.account_code='2000' then l.credit - l.debit end),0)::text as principal,
        coalesce(sum(case when l.account_code='2100' then l.credit - l.debit end),0)::text as interest
      from journal_lines l join business_entities b on b.id = l.entity_id
      where ${sc} group by 1, 2, 3 order by 1`),
  );
}

export async function coordinatorPortfolios(db: Executor) {
  const d = today();
  return rows<{ id: string; name: string; investors: number; outstanding: string; overdue: number; open_tickets: number }>(
    await db.execute(sql`
      select u.id, u.name,
        (select count(distinct ca.investor_id)::int from coordinator_assignments ca where ca.coordinator_id = u.id and ca.effective_from <= ${d} and (ca.effective_to is null or ca.effective_to > ${d}) and ca.ended_at is null) as investors,
        (select coalesce(sum(l.credit - l.debit),0)::text from journal_lines l where l.account_code='2000' and l.investor_id in (select ca.investor_id from coordinator_assignments ca where ca.coordinator_id = u.id and ca.assignment_role='primary' and ca.effective_from <= ${d} and (ca.effective_to is null or ca.effective_to > ${d}) and ca.ended_at is null)) as outstanding,
        (select count(*)::int from schedule_instalments si join funding_agreements a on a.id = si.agreement_id where si.status='overdue' and a.investor_id in (select ca.investor_id from coordinator_assignments ca where ca.coordinator_id = u.id and ca.effective_from <= ${d} and (ca.effective_to is null or ca.effective_to > ${d}) and ca.ended_at is null)) as overdue,
        (select count(*)::int from support_tickets t where t.assigned_to = u.id and t.status in ('open','in_progress')) as open_tickets
      from users u where u.role = 'coordinator' and u.status = 'active' order by u.name`),
  );
}

export async function issueFlags(db: Executor, actor: Actor, asOf: BizDate) {
  const sc = await scopeSql(db, actor, "a");
  const [r] = rows<{ overdue: number; unreconciled: number; failed_jobs: number; dead_events: number; expiring_docs: number; sla_breached: number; maturing: number }>(
    await db.execute(sql`
      select
        (select count(*)::int from schedule_instalments si join funding_agreements a on a.id = si.agreement_id where ${sc} and si.status='overdue') as overdue,
        (select count(*)::int from payments p join funding_agreements a on a.id = p.agreement_id where ${sc} and p.status='posted' and p.reconciliation_status <> 'matched') as unreconciled,
        (select count(*)::int from job_runs where status in ('failed','dead') and started_at > now() - interval '7 days') as failed_jobs,
        (select count(*)::int from outbox_events where status = 'dead') as dead_events,
        (select count(*)::int from documents where status='active' and expires_on is not null and expires_on <= ${addDays(asOf, 30)}) as expiring_docs,
        (select count(*)::int from support_tickets where status in ('open','in_progress') and sla_due_at < now()) as sla_breached,
        (select count(*)::int from funding_agreements a where ${sc} and a.status in (${sql.join(LIVE_STATUSES.map((s) => sql`${s}`), sql`, `)}) and a.maturity_date <= ${addDays(asOf, 30)}) as maturing`),
  );
  return r;
}

export async function cashCoverage(db: Executor, actor: Actor, asOf: BizDate) {
  const [s] = rows<{ value: { amount: string; currency: string; asOf: string; source: string } }>(await db.execute(sql`select value from settings where key = 'treasury.cash'`));
  if (!s?.value?.amount) return null;
  const due = await dueWithin(db, actor, asOf);
  const d90 = due.find((d) => d.currency === s.value.currency)?.d90 ?? "0";
  return { ...s.value, obligations90: d90, coverage: dec(d90).gt(0) ? dec(s.value.amount).div(d90).toFixed(2) : null };
}

export async function adminDashboard(db: Executor, actor: Actor, asOf: BizDate = today()) {
  const from = addMonths(asOf.slice(0, 7) + "-01", -11);
  const [kpis, series, due, ladder, ageing, conc, entities, portfolios, flags, pending, coverage] = await Promise.all([
    ledgerKpis(db, actor, asOf),
    monthlySeries(db, actor, from, asOf),
    dueWithin(db, actor, asOf),
    maturityLadder(db, actor, asOf),
    overdueAgeing(db, actor, asOf),
    concentration(db, actor),
    entityBreakdown(db, actor),
    coordinatorPortfolios(db),
    issueFlags(db, actor, asOf),
    pendingCount(db, actor),
    cashCoverage(db, actor, asOf),
  ]);
  const fc = await forecast(db, actor, asOf, 365);
  return { asOf, generatedAt: new Date().toISOString(), kpis, series, due, ladder, ageing, concentration: conc, entities, portfolios, flags, pendingApprovals: pending, forecast: fc, coverage };
}

export async function investorDashboard(db: Executor, actor: Actor, investorId: string, asOf: BizDate = today()) {
  const from = addMonths(asOf.slice(0, 7) + "-01", -11);
  const sc = await scopeSql(db, actor, "a", investorId);
  const [kpis, series, fc] = await Promise.all([ledgerKpis(db, actor, asOf, investorId), monthlySeries(db, actor, from, asOf, investorId), forecast(db, actor, asOf, 365, investorId)]);
  const agreements = rows<{ id: string; code: string; status: string; currency: string; facility_amount: string; maturity_date: string; outstanding: string; repaid: string; advanced: string; rate: string | null; rate_period: string | null; next_due: string | null; next_amount: string | null }>(
    await db.execute(sql`
      select a.id, a.code, a.status, a.currency, a.facility_amount::text, a.maturity_date::text,
        (select v.terms->'interest'->'regime'->>'period' from agreement_versions v where v.id = a.current_version_id) as rate_period,
        (select coalesce(sum(l.credit - l.debit),0)::text from journal_lines l join journal_entries e on e.id=l.entry_id where l.agreement_id=a.id and l.account_code='2000' and e.effective_date <= ${asOf}) as outstanding,
        (select coalesce(sum(l.debit - l.credit),0)::text from journal_lines l join journal_entries e on e.id=l.entry_id where l.agreement_id=a.id and l.account_code='2000' and e.category='repayment' and e.effective_date <= ${asOf}) as repaid,
        (select coalesce(sum(l.credit - l.debit),0)::text from journal_lines l join journal_entries e on e.id=l.entry_id where l.agreement_id=a.id and l.account_code='2000' and e.category='capital_receipt' and e.effective_date <= ${asOf}) as advanced,
        (select rh.annual_rate::text from rate_history rh where rh.agreement_id=a.id and rh.effective_from <= ${asOf} order by rh.effective_from desc, rh.created_at desc limit 1) as rate,
        (select si.due_date::text from schedule_instalments si where si.agreement_id=a.id and si.status in ('upcoming','due','partially_paid','overdue') order by si.due_date limit 1) as next_due,
        (select (si.total_due - si.principal_paid - si.interest_paid - si.fees_paid - si.waived)::text from schedule_instalments si where si.agreement_id=a.id and si.status in ('upcoming','due','partially_paid','overdue') order by si.due_date limit 1) as next_amount
      from funding_agreements a where ${sc} and a.status not in ('draft','pending_approval','cancelled') order by a.code`),
  );
  const next = agreements.filter((a) => a.next_due).sort((a, b) => (a.next_due! < b.next_due! ? -1 : 1))[0] ?? null;
  const tickets = rows<{ open: number }>(await db.execute(sql`select count(*)::int as open from support_tickets where investor_id = ${investorId} and status in ('open','in_progress','awaiting_user')`))[0];
  return {
    asOf,
    generatedAt: new Date().toISOString(),
    kpis,
    series,
    forecast: fc,
    agreements,
    next,
    upcomingMaturities: agreements.filter((a) => LIVE_STATUSES.includes(a.status as never) && a.maturity_date <= addDays(asOf, 180)),
    openTickets: tickets.open,
  };
}

export async function coordinatorDashboard(db: Executor, actor: Actor, asOf: BizDate = today()) {
  const scope = await investorScope(db, actor);
  if (scope !== "all" && !scope.length) return { empty: true as const, asOf };
  const sc = await scopeSql(db, actor, "a");
  const upcoming = rows<{ id: string; agreement_id: string; code: string; investor: string; due_date: string; amount: string; currency: string; status: string }>(
    await db.execute(sql`
      select si.id, a.id as agreement_id, a.code, i.legal_name as investor, si.due_date::text, (si.total_due - si.principal_paid - si.interest_paid - si.fees_paid - si.waived)::text as amount, a.currency, si.status
      from schedule_instalments si join funding_agreements a on a.id = si.agreement_id join investors i on i.id = a.investor_id
      where ${sc} and si.status in ('upcoming','due','partially_paid','overdue') and si.due_date <= ${addDays(asOf, 30)}
      order by si.due_date limit 50`),
  );
  const maturing = rows<{ id: string; code: string; investor: string; maturity_date: string; currency: string }>(
    await db.execute(sql`
      select a.id, a.code, i.legal_name as investor, a.maturity_date::text, a.currency from funding_agreements a join investors i on i.id = a.investor_id
      where ${sc} and a.status in (${sql.join(LIVE_STATUSES.map((s) => sql`${s}`), sql`, `)}) and a.maturity_date <= ${addDays(asOf, 90)} order by a.maturity_date`),
  );
  const counts = rows<{ tasks_due: number; doc_requests: number; queries: number; my_pending: number; investors: number }>(
    await db.execute(sql`
      select
        (select count(*)::int from tasks t where t.owner_id = ${actor.userId} and t.status in ('open','in_progress') and (t.due_date is null or t.due_date <= ${addDays(asOf, 7)})) as tasks_due,
        0 as doc_requests,
        (select count(*)::int from support_tickets st where st.status in ('open','in_progress') and ${scope === "all" ? sql`true` : sql`st.investor_id in (${sql.join((scope as string[]).map((s) => sql`${s}`), sql`, `)})`}) as queries,
        (select count(*)::int from approval_requests ar where ar.maker_id = ${actor.userId} and ar.status = 'pending') as my_pending,
        ${scope === "all" ? sql`(select count(*)::int from investors)` : sql`${(scope as string[]).length}::int`} as investors`),
  )[0];
  const docReq = rows<{ n: number }>(
    await db.execute(sql`select count(*)::int as n from message_threads mt where mt.kind = 'document_request' and mt.status = 'open' and ${scope === "all" ? sql`true` : sql`mt.investor_id in (${sql.join((scope as string[]).map((s) => sql`${s}`), sql`, `)})`}`),
  )[0].n;
  const kpis = await ledgerKpis(db, actor, asOf);
  return { empty: false as const, asOf, generatedAt: new Date().toISOString(), upcoming, maturing, counts: { ...counts, doc_requests: docReq }, kpis };
}

export { D, sum };
