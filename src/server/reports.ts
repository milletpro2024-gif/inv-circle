/**
 * Administrative and coordinator reports. Every report applies the same row
 * scope as the screens (investor/entity scope), states its as-of date and
 * generation time, and can be exported (CSV / XLSX / PDF) through the same path.
 * Scenario forecasts run the interest engine on hypothetical terms and never post.
 */
import { sql, type SQL } from "drizzle-orm";
import type { Executor } from "@/db/client";
import { agreementVersions } from "@/db/schema";
import { eq } from "drizzle-orm";
import { addDays, addMonths, today, type BizDate } from "@/domain/dates";
import { dec, D, sum, type Dec } from "@/domain/money";
import { generateSchedule, type AgreementTerms } from "@/domain/interest";
import { rows } from "./ids";
import { forbidden, invalid } from "./errors";
import { type Actor, can, investorScope } from "./rbac";
import { LIVE_STATUSES } from "./agreements";
import { CATEGORY_LABELS } from "./ledger";
import type { Column, Row } from "./exporters";

export interface ReportParams {
  from?: BizDate;
  to?: BizDate;
  asOf?: BizDate;
  entityId?: string;
  investorId?: string;
  agreementId?: string;
  status?: string;
  currency?: string;
  coordinatorId?: string;
  days?: number;
}

export interface ReportResult {
  key: string;
  title: string;
  description: string;
  columns: (Column & { width: number })[];
  rows: Row[];
  meta: string[];
  totals?: Row;
}

interface ReportDef {
  title: string;
  description: string;
  adminOnly?: boolean;
  filters: (keyof ReportParams)[];
  run(db: Executor, actor: Actor, p: Required<Pick<ReportParams, "asOf">> & ReportParams, scope: SQL): Promise<Omit<ReportResult, "key" | "title" | "description" | "meta">>;
}

const live = () => sql.join(LIVE_STATUSES.map((s) => sql`${s}`), sql`, `);
const n = (k: string, label: string, width = 90) => ({ key: k, label, numeric: true, width });
const t = (k: string, label: string, width = 90) => ({ key: k, label, width });

async function agreementScope(db: Executor, actor: Actor, p: ReportParams): Promise<SQL> {
  const s = await investorScope(db, actor);
  const parts: SQL[] = [];
  if (s !== "all") parts.push(s.length ? sql`a.investor_id in (${sql.join(s.map((x) => sql`${x}`), sql`, `)})` : sql`false`);
  if (actor.role === "admin" && !actor.allEntities) parts.push(actor.entityIds.length ? sql`a.entity_id in (${sql.join(actor.entityIds.map((x) => sql`${x}`), sql`, `)})` : sql`false`);
  if (p.entityId) parts.push(sql`a.entity_id = ${p.entityId}`);
  if (p.investorId) parts.push(sql`a.investor_id = ${p.investorId}`);
  if (p.agreementId) parts.push(sql`a.id = ${p.agreementId}`);
  if (p.currency) parts.push(sql`a.currency = ${p.currency}`);
  if (p.coordinatorId) {
    const d = today();
    parts.push(sql`exists (select 1 from coordinator_assignments ca where ca.investor_id = a.investor_id and ca.coordinator_id = ${p.coordinatorId} and ca.effective_from <= ${d} and (ca.effective_to is null or ca.effective_to > ${d}) and ca.ended_at is null)`);
  }
  return parts.length ? sql.join(parts, sql` and `) : sql`true`;
}

const bal = (code: string, asOf: BizDate) => sql`(select coalesce(sum(l.credit - l.debit),0) from journal_lines l join journal_entries e on e.id = l.entry_id where l.agreement_id = a.id and l.account_code = ${code} and e.effective_date <= ${asOf})`;

export const REPORTS: Record<string, ReportDef> = {
  borrowing_register: {
    title: "Borrowing register",
    description: "Every agreement with contractual terms and ledger balances as of the selected date.",
    filters: ["asOf", "entityId", "investorId", "status", "currency", "coordinatorId"],
    async run(db, actor, p, scope) {
      const r = rows<Row>(
        await db.execute(sql`
          select a.code, i.legal_name as investor, b.code as entity, a.currency, a.status, a.start_date::text as start_date, a.maturity_date::text as maturity_date,
            a.facility_amount::text as facility, ${bal("2000", p.asOf)}::text as principal, ${bal("2100", p.asOf)}::text as interest,
            (select (rh.annual_rate * 100)::numeric(10,4)::text from rate_history rh where rh.agreement_id = a.id and rh.effective_from <= ${p.asOf} order by rh.effective_from desc, rh.created_at desc limit 1) as rate
          from funding_agreements a join investors i on i.id = a.investor_id join business_entities b on b.id = a.entity_id
          where ${scope} ${p.status ? (p.status === "live" ? sql`and a.status in (${live()})` : sql`and a.status = ${p.status}`) : sql`and a.status not in ('draft','cancelled')`}
          order by a.code`),
      );
      return {
        columns: [t("code", "Agreement", 70), t("investor", "Investor", 150), t("entity", "Entity", 60), t("currency", "Cur", 35), t("status", "Status", 80), t("start_date", "Start", 65), t("maturity_date", "Maturity", 65), n("rate", "Rate %", 50), n("facility", "Facility"), n("principal", "Principal o/s"), n("interest", "Interest payable")],
        rows: r,
        totals: { code: "Total", facility: sum(r.map((x) => String(x.facility))).toFixed(2), principal: sum(r.map((x) => String(x.principal))).toFixed(2), interest: sum(r.map((x) => String(x.interest))).toFixed(2) },
      };
    },
  },
  investor_liabilities: {
    title: "Investor-wise liabilities",
    description: "Principal, interest and charges payable per investor and currency.",
    filters: ["asOf", "entityId", "investorId", "currency", "coordinatorId"],
    async run(db, actor, p, scope) {
      const r = rows<Row>(
        await db.execute(sql`
          select i.code, i.legal_name as investor, a.currency, count(distinct a.id)::int as agreements,
            coalesce(sum(case when l.account_code='2000' then l.credit - l.debit end),0)::text as principal,
            coalesce(sum(case when l.account_code='2100' then l.credit - l.debit end),0)::text as interest,
            coalesce(sum(case when l.account_code in ('2150','2160') then l.credit - l.debit end),0)::text as charges,
            coalesce(sum(case when l.account_code in ('2000','2100','2150','2160') then l.credit - l.debit end),0)::text as total
          from funding_agreements a join investors i on i.id = a.investor_id
          join journal_lines l on l.agreement_id = a.id join journal_entries e on e.id = l.entry_id
          where ${scope} and e.effective_date <= ${p.asOf}
          group by i.code, i.legal_name, a.currency order by total desc`),
      );
      return { columns: [t("code", "Investor ID", 70), t("investor", "Investor", 180), t("currency", "Cur", 40), n("agreements", "Agreements", 60), n("principal", "Principal"), n("interest", "Interest"), n("charges", "Charges"), n("total", "Total payable")], rows: r, totals: { code: "Total", principal: sum(r.map((x) => String(x.principal))).toFixed(2), interest: sum(r.map((x) => String(x.interest))).toFixed(2), total: sum(r.map((x) => String(x.total))).toFixed(2) } };
    },
  },
  interest_expense: {
    title: "Interest expense",
    description: "Interest, default interest and discount amortisation recognised per month, entity and currency.",
    adminOnly: true,
    filters: ["from", "to", "entityId", "currency"],
    async run(db, actor, p, scope) {
      const r = rows<Row>(
        await db.execute(sql`
          select to_char(e.effective_date,'YYYY-MM') as month, b.code as entity, l.currency,
            coalesce(sum(case when l.account_code='5000' then l.debit - l.credit end),0)::text as interest,
            coalesce(sum(case when l.account_code='5100' then l.debit - l.credit end),0)::text as penal,
            coalesce(sum(case when l.account_code='5050' then l.debit - l.credit end),0)::text as discount,
            coalesce(sum(case when l.account_code in ('5000','5100','5050','5200') then l.debit - l.credit end),0)::text as total
          from journal_lines l join journal_entries e on e.id = l.entry_id join business_entities b on b.id = l.entity_id
          join funding_agreements a on a.id = l.agreement_id
          where ${scope} and e.effective_date between ${p.from!} and ${p.to!}
          group by 1, 2, 3 order by 1, 2`),
      );
      return { columns: [t("month", "Month", 60), t("entity", "Entity", 70), t("currency", "Cur", 40), n("interest", "Interest"), n("penal", "Default interest"), n("discount", "Discount amort."), n("total", "Total expense")], rows: r, totals: { month: "Total", total: sum(r.map((x) => String(x.total))).toFixed(2), interest: sum(r.map((x) => String(x.interest))).toFixed(2) } };
    },
  },
  repayment_forecast: {
    title: "Repayment forecast",
    description: "Contractual (projected) instalments due in the window. Projections are not guaranteed.",
    filters: ["asOf", "days", "entityId", "investorId", "currency", "coordinatorId"],
    async run(db, actor, p, scope) {
      const days = p.days ?? 90;
      const r = rows<Row>(
        await db.execute(sql`
          select si.due_date::text as due_date, a.code, i.legal_name as investor, a.currency, si.seq, si.status,
            (si.principal_due - si.principal_paid)::text as principal, greatest(si.interest_due - si.interest_paid - si.waived, 0)::text as interest,
            (si.total_due - si.principal_paid - si.interest_paid - si.fees_paid - si.waived)::text as total
          from schedule_instalments si join funding_agreements a on a.id = si.agreement_id join investors i on i.id = a.investor_id
          where ${scope} and si.status not in ('superseded','paid','waived') and si.due_date <= ${addDays(p.asOf, days)} and a.status in (${live()})
          order by si.due_date, a.code`),
      );
      return { columns: [t("due_date", "Due", 65), t("code", "Agreement", 70), t("investor", "Investor", 160), t("currency", "Cur", 40), n("seq", "#", 30), t("status", "Status", 70), n("principal", "Principal"), n("interest", "Interest"), n("total", "Total due")], rows: r, totals: { due_date: "Total", principal: sum(r.map((x) => String(x.principal))).toFixed(2), interest: sum(r.map((x) => String(x.interest))).toFixed(2), total: sum(r.map((x) => String(x.total))).toFixed(2) } };
    },
  },
  maturity_ladder: {
    title: "Maturity ladder",
    description: "Outstanding principal by time to maturity.",
    filters: ["asOf", "entityId", "currency", "coordinatorId"],
    async run(db, actor, p, scope) {
      const r = rows<Row>(
        await db.execute(sql`
          with x as (select a.currency, a.maturity_date, ${bal("2000", p.asOf)} as outstanding from funding_agreements a where ${scope} and a.status in (${live()}))
          select currency,
            case when maturity_date < ${p.asOf} then '0 Matured' when maturity_date <= ${addMonths(p.asOf, 3)} then '1 0–3 months' when maturity_date <= ${addMonths(p.asOf, 6)} then '2 3–6 months'
                 when maturity_date <= ${addMonths(p.asOf, 12)} then '3 6–12 months' when maturity_date <= ${addMonths(p.asOf, 24)} then '4 1–2 years' else '5 2+ years' end as bucket,
            count(*)::int as agreements, coalesce(sum(outstanding),0)::text as outstanding
          from x group by 1, 2 order by 1, 2`),
      );
      return { columns: [t("currency", "Cur", 40), t("bucket", "Maturity bucket", 140), n("agreements", "Agreements", 70), n("outstanding", "Principal outstanding", 120)], rows: r.map((x) => ({ ...x, bucket: String(x.bucket).slice(2) })) };
    },
  },
  overdue_ageing: {
    title: "Overdue ageing",
    description: "Unpaid instalments past their due date by age bucket.",
    filters: ["asOf", "entityId", "investorId", "currency", "coordinatorId"],
    async run(db, actor, p, scope) {
      const r = rows<Row>(
        await db.execute(sql`
          select a.code, i.legal_name as investor, a.currency, si.seq, si.due_date::text as due_date, (${p.asOf}::date - si.due_date)::int as days,
            case when (${p.asOf}::date - si.due_date) <= 30 then '1–30' when (${p.asOf}::date - si.due_date) <= 60 then '31–60' when (${p.asOf}::date - si.due_date) <= 90 then '61–90' else '90+' end as bucket,
            (si.total_due - si.principal_paid - si.interest_paid - si.fees_paid - si.waived)::text as unpaid
          from schedule_instalments si join funding_agreements a on a.id = si.agreement_id join investors i on i.id = a.investor_id
          where ${scope} and si.status = 'overdue' order by days desc`),
      );
      return { columns: [t("code", "Agreement", 70), t("investor", "Investor", 160), t("currency", "Cur", 40), n("seq", "#", 30), t("due_date", "Due", 65), n("days", "Days", 45), t("bucket", "Bucket", 50), n("unpaid", "Unpaid")], rows: r, totals: { code: "Total", unpaid: sum(r.map((x) => String(x.unpaid))).toFixed(2) } };
    },
  },
  coordinator_portfolio: {
    title: "Coordinator portfolio",
    description: "Assigned investors, outstanding principal and open items by coordinator.",
    adminOnly: true,
    filters: ["asOf"],
    async run(db) {
      const d = today();
      const r = rows<Row>(
        await db.execute(sql`
          select u.name as coordinator, u.email,
            (select count(distinct ca.investor_id)::int from coordinator_assignments ca where ca.coordinator_id = u.id and ca.effective_from <= ${d} and (ca.effective_to is null or ca.effective_to > ${d}) and ca.ended_at is null) as investors,
            (select coalesce(sum(l.credit - l.debit),0)::text from journal_lines l where l.account_code='2000' and l.investor_id in (select ca.investor_id from coordinator_assignments ca where ca.coordinator_id = u.id and ca.assignment_role='primary' and ca.effective_from <= ${d} and (ca.effective_to is null or ca.effective_to > ${d}) and ca.ended_at is null)) as outstanding,
            (select count(*)::int from support_tickets st where st.assigned_to = u.id and st.status in ('open','in_progress')) as open_tickets,
            (select count(*)::int from tasks tk where tk.owner_id = u.id and tk.status in ('open','in_progress')) as open_tasks
          from users u where u.role = 'coordinator' order by u.name`),
      );
      return { columns: [t("coordinator", "Coordinator", 140), t("email", "Email", 180), n("investors", "Investors", 60), n("outstanding", "Primary portfolio o/s", 120), n("open_tickets", "Open tickets", 70), n("open_tasks", "Open tasks", 70)], rows: r };
    },
  },
  entity_balances: {
    title: "Entity-wise balances",
    description: "Borrowings and liabilities by borrowing entity/division.",
    adminOnly: true,
    filters: ["asOf", "currency"],
    async run(db, actor, p, scope) {
      const r = rows<Row>(
        await db.execute(sql`
          select b.code, b.name, l.currency,
            coalesce(sum(case when l.account_code='2000' then l.credit - l.debit end),0)::text as principal,
            coalesce(sum(case when l.account_code='2100' then l.credit - l.debit end),0)::text as interest,
            coalesce(sum(case when l.account_code='2200' then l.credit - l.debit end),0)::text as tds,
            coalesce(sum(case when l.account_code='1000' then l.debit - l.credit end),0)::text as net_cash
          from journal_lines l join journal_entries e on e.id = l.entry_id join business_entities b on b.id = l.entity_id
          join funding_agreements a on a.id = l.agreement_id
          where ${scope} and e.effective_date <= ${p.asOf} group by 1, 2, 3 order by 1`),
      );
      return { columns: [t("code", "Entity", 70), t("name", "Name", 180), t("currency", "Cur", 40), n("principal", "Principal"), n("interest", "Interest payable"), n("tds", "TDS payable"), n("net_cash", "Net cash in/(out)")], rows: r };
    },
  },
  journal: {
    title: "Journal",
    description: "Posted journal entries with balanced debit/credit totals.",
    adminOnly: true,
    filters: ["from", "to", "entityId", "investorId", "agreementId", "currency"],
    async run(db, actor, p, scope) {
      const r = rows<Row>(
        await db.execute(sql`
          select e.entry_no, e.effective_date::text as effective_date, e.posting_date::text as posting_date, a.code, e.category, e.description, e.reference, e.currency,
            coalesce(sum(l.debit),0)::text as debit, coalesce(sum(l.credit),0)::text as credit
          from journal_entries e join journal_lines l on l.entry_id = e.id left join funding_agreements a on a.id = e.agreement_id
          where (${scope} or e.agreement_id is null) and e.effective_date between ${p.from!} and ${p.to!}
          group by e.id, e.entry_no, e.effective_date, e.posting_date, a.code, e.category, e.description, e.reference, e.currency
          order by e.entry_no`),
      );
      return {
        columns: [n("entry_no", "#", 40), t("effective_date", "Effective", 65), t("posting_date", "Posted", 65), t("code", "Agreement", 70), t("category", "Category", 90), t("description", "Description", 200), t("reference", "Reference", 80), t("currency", "Cur", 35), n("debit", "Debits"), n("credit", "Credits")],
        rows: r.map((x) => ({ ...x, category: CATEGORY_LABELS[String(x.category)] ?? x.category })),
        totals: { entry_no: "", description: "Totals", debit: sum(r.map((x) => String(x.debit))).toFixed(2), credit: sum(r.map((x) => String(x.credit))).toFixed(2) },
      };
    },
  },
  reconciliation: {
    title: "Reconciliation",
    description: "Bank statement lines and their matching status.",
    adminOnly: true,
    filters: ["from", "to", "entityId", "status"],
    async run(db, actor, p) {
      const r = rows<Row>(
        await db.execute(sql`
          select ri.txn_date::text as txn_date, b.code as entity, ri.direction, ri.amount::text as amount, ri.reference, ri.description, ri.status, ri.matched_amount::text as matched, ri.note
          from reconciliation_items ri join business_entities b on b.id = ri.entity_id
          where ri.txn_date between ${p.from!} and ${p.to!} ${p.entityId ? sql`and ri.entity_id = ${p.entityId}` : sql``} ${p.status ? sql`and ri.status = ${p.status}` : sql``}
          order by ri.txn_date`),
      );
      return { columns: [t("txn_date", "Date", 65), t("entity", "Entity", 60), t("direction", "Dr/Cr", 45), n("amount", "Amount"), t("reference", "Reference", 90), t("description", "Description", 180), t("status", "Status", 60), n("matched", "Matched"), t("note", "Note", 120)], rows: r };
    },
  },
  adjustments: {
    title: "Adjustments, waivers & reversals",
    description: "Maker-checker approved corrections with approvers.",
    adminOnly: true,
    filters: ["from", "to", "entityId", "investorId"],
    async run(db, actor, p, scope) {
      const r = rows<Row>(
        await db.execute(sql`
          select e.entry_no, e.effective_date::text as effective_date, a.code, e.category, e.description, e.currency, coalesce(sum(l.debit),0)::text as amount,
            mk.name as maker, ck.name as checker, ar.code as approval
          from journal_entries e join journal_lines l on l.entry_id = e.id left join funding_agreements a on a.id = e.agreement_id
          left join users mk on mk.id = e.initiator_id left join users ck on ck.id = e.checker_id left join approval_requests ar on ar.id = e.approval_request_id
          where ${scope} and e.category in ('adjustment','waiver','reversal','capitalisation') and e.effective_date between ${p.from!} and ${p.to!}
          group by e.id, e.entry_no, e.effective_date, a.code, e.category, e.description, e.currency, mk.name, ck.name, ar.code order by e.entry_no`),
      );
      return { columns: [n("entry_no", "#", 40), t("effective_date", "Effective", 65), t("code", "Agreement", 70), t("category", "Type", 80), t("description", "Description", 200), t("currency", "Cur", 35), n("amount", "Amount"), t("maker", "Maker", 90), t("checker", "Checker", 90), t("approval", "Approval", 70)], rows: r };
    },
  },
};

export function availableReports(actor: Actor) {
  if (!can(actor, "reports.view")) return [];
  return Object.entries(REPORTS)
    .filter(([, d]) => !d.adminOnly || can(actor, "reports.admin"))
    .map(([key, d]) => ({ key, title: d.title, description: d.description, filters: d.filters }));
}

export async function runReport(db: Executor, actor: Actor, key: string, raw: ReportParams): Promise<ReportResult> {
  const def = REPORTS[key];
  if (!def) throw invalid("Unknown report.");
  if (!can(actor, "reports.view") || (def.adminOnly && !can(actor, "reports.admin"))) throw forbidden();
  const asOf = raw.asOf ?? today();
  const p = { ...raw, asOf, from: raw.from ?? addMonths(asOf, -12), to: raw.to ?? asOf };
  const scope = await agreementScope(db, actor, p);
  const res = await def.run(db, actor, p, scope);
  const filters = Object.entries(raw).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${k}=${v}`);
  return {
    key,
    title: def.title,
    description: def.description,
    meta: [
      `${def.title} · ${def.filters.includes("from") ? `Period ${p.from} to ${p.to}` : `As of ${asOf}`}`,
      `Generated ${new Date().toISOString()} by ${actor.name} (${actor.role}) · Scope: ${actor.role === "admin" && actor.allEntities ? "all entities" : "restricted"}${filters.length ? ` · Filters: ${filters.join(", ")}` : ""}`,
    ],
    ...res,
  };
}

// ─── Scenario forecasting (never posts) ───

export interface ScenarioInput {
  horizonDays: 30 | 90 | 180 | 365;
  rateShockBps?: number;
  prepaymentPct?: number;
  extensionMonths?: number;
  refinanceRate?: string | null;
  currency?: string;
  entityId?: string;
}

export async function runScenario(db: Executor, actor: Actor, input: ScenarioInput) {
  if (!can(actor, "reports.view")) throw forbidden();
  const asOf = today();
  const end = addDays(asOf, input.horizonDays);
  const scope = await agreementScope(db, actor, { currency: input.currency, entityId: input.entityId });
  const ags = rows<{ id: string; code: string; currency: string; current_version_id: string; outstanding: string }>(
    await db.execute(sql`select a.id, a.code, a.currency, a.current_version_id, ${bal("2000", asOf)}::text as outstanding from funding_agreements a where ${scope} and a.status in (${live()})`),
  );
  const base = new Map<string, { principal: Dec; interest: Dec }>();
  const scen = new Map<string, { principal: Dec; interest: Dec }>();
  const add = (m: Map<string, { principal: Dec; interest: Dec }>, key: string, p: string, i: string) => {
    const cur = m.get(key) ?? { principal: new D(0), interest: new D(0) };
    m.set(key, { principal: cur.principal.plus(p), interest: cur.interest.plus(i) });
  };
  const skipped: string[] = [];
  for (const a of ags) {
    const [v] = await db.select().from(agreementVersions).where(eq(agreementVersions.id, a.current_version_id));
    const terms = v.terms as AgreementTerms;
    const opening = dec(a.outstanding);
    if (opening.lte(0) || terms.maturityDate <= asOf) continue;
    try {
      const baseSch = generateSchedule(terms, { regenerateFrom: asOf, openingBalance: opening.toFixed(2), trusted: true });
      for (const i of baseSch.instalments) if (i.dueDate <= end) add(base, `${a.currency}|${i.dueDate.slice(0, 7)}`, i.principalDue, i.interestDue);
      const t2: AgreementTerms = JSON.parse(JSON.stringify(terms));
      if (input.extensionMonths) t2.maturityDate = addMonths(t2.maturityDate, input.extensionMonths);
      const shock = dec(input.rateShockBps ?? 0).div(10000);
      if (input.refinanceRate) t2.interest.regime = { kind: "fixed", rate: input.refinanceRate };
      else if (!shock.isZero()) {
        const r = t2.interest.regime;
        if (r.kind === "fixed") r.rate = dec(r.rate).plus(shock).toString();
        else if (r.kind === "floating") r.spread = dec(r.spread).plus(shock).toString();
        else if (r.kind === "step") r.steps = r.steps.map((s) => ({ ...s, rate: dec(s.rate).plus(shock).toString() }));
        else if (r.kind === "tiered") r.slabs = r.slabs.map((s) => ({ ...s, rate: dec(s.rate).plus(shock).toString() }));
      }
      const opening2 = opening.times(new D(1).minus(dec(input.prepaymentPct ?? 0).div(100))).toDecimalPlaces(2);
      if (dec(input.prepaymentPct ?? 0).gt(0)) add(scen, `${a.currency}|${asOf.slice(0, 7)}`, opening.minus(opening2).toFixed(2), "0");
      if (opening2.gt(0)) {
        const s2 = generateSchedule(t2, { regenerateFrom: asOf, openingBalance: opening2.toFixed(2), trusted: true });
        for (const i of s2.instalments) if (i.dueDate <= end) add(scen, `${a.currency}|${i.dueDate.slice(0, 7)}`, i.principalDue, i.interestDue);
      }
    } catch {
      skipped.push(a.code);
    }
  }
  const keys = [...new Set([...base.keys(), ...scen.keys()])].sort();
  return {
    asOf,
    horizonDays: input.horizonDays,
    assumptions: [
      "Scenario projections are isolated calculations on hypothetical terms; nothing is posted to the ledger.",
      `Rate shock: ${input.rateShockBps ?? 0} bps${input.refinanceRate ? `; refinanced at ${dec(input.refinanceRate).times(100).toFixed(2)}% fixed` : ""}.`,
      `Prepayment today: ${input.prepaymentPct ?? 0}% of outstanding principal; maturity extension: ${input.extensionMonths ?? 0} months.`,
      "Opening balances are posted ledger principal as of today; interest payable already accrued is excluded.",
    ],
    skipped,
    rows: keys.map((k) => {
      const [currency, month] = k.split("|");
      const b = base.get(k) ?? { principal: new D(0), interest: new D(0) };
      const s = scen.get(k) ?? { principal: new D(0), interest: new D(0) };
      return {
        currency,
        month,
        basePrincipal: b.principal.toFixed(2),
        baseInterest: b.interest.toFixed(2),
        scenarioPrincipal: s.principal.toFixed(2),
        scenarioInterest: s.interest.toFixed(2),
        delta: s.principal.plus(s.interest).minus(b.principal).minus(b.interest).toFixed(2),
      };
    }),
  };
}
