import Link from "next/link";
import { AlertTriangle, CalendarClock, CheckSquare, FileWarning, Scale, ServerCrash, LifeBuoy, ArrowRight } from "lucide-react";
import { getDb } from "@/db/client";
import { adminDashboard, coordinatorDashboard, investorDashboard } from "@/server/dashboards";
import { coordinatorProfileFor } from "@/server/communication";
import type { Actor } from "@/server/rbac";
import { AsOf, Card, DateText, EmptyState, Kpi, Money, Notice, PageHeader, Rate, StatusBadge, ProgressBar, humanize, sp1 } from "@/components/ui";
import { DonutChart, MoneyChart } from "@/components/charts";
import { dec, formatMoney, formatRate } from "@/domain/money";
import { isBizDate, today } from "@/domain/dates";
import { STATUS_LABELS, type AgreementStatus } from "@/server/agreements";

type SP = Record<string, string | string[] | undefined>;

function AsOfPicker({ value, action }: { value: string; action: string }) {
  return (
    <form method="get" action={action} className="flex items-end gap-2">
      <label className="flex flex-col gap-1">
        <span className="label">Financial as-of date</span>
        <input type="date" name="asOf" defaultValue={value} max={today()} className="input h-9" />
      </label>
      <button className="btn-secondary h-9">Apply</button>
    </form>
  );
}

export async function AdminOverview({ actor, sp }: { actor: Actor; sp: SP }) {
  const db = await getDb();
  const asOf = sp1(sp.asOf) && isBizDate(sp1(sp.asOf)) ? sp1(sp.asOf)! : today();
  const d = await adminDashboard(db, actor, asOf);
  const f = d.flags;
  const flags = [
    { n: f.overdue, label: "Overdue instalments", href: "/admin/reports?report=overdue_ageing", icon: AlertTriangle, tone: "text-rose" },
    { n: d.pendingApprovals, label: "Approvals awaiting you", href: "/admin/approvals", icon: CheckSquare, tone: "text-gold" },
    { n: f.unreconciled, label: "Unreconciled payments", href: "/admin/reconciliation", icon: Scale, tone: "text-gold" },
    { n: f.maturing, label: "Maturing in 30 days", href: "/admin/agreements?maturing=30", icon: CalendarClock, tone: "text-cyan" },
    { n: f.sla_breached, label: "Tickets past SLA", href: "/admin/communication?tab=tickets", icon: LifeBuoy, tone: "text-rose" },
    { n: f.expiring_docs, label: "Documents expiring", href: "/admin/documents", icon: FileWarning, tone: "text-gold" },
    { n: f.failed_jobs + f.dead_events, label: "Failed jobs / dead events", href: "/admin/settings?tab=jobs", icon: ServerCrash, tone: "text-rose" },
  ];
  return (
    <>
      <PageHeader title="Command centre" subtitle={<AsOf asOf={d.asOf} generatedAt={d.generatedAt} note="ledger-posted values; projections are contractual, not guaranteed" />} actions={<AsOfPicker value={asOf} action="/admin/overview" />} />
      <div className="mb-6 flex flex-wrap gap-2" aria-label="Issue flags">
        {flags.map((x) => (
          <Link key={x.label} href={x.href} className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-semibold ${x.n ? "border-line bg-surface hover:bg-surface-2" : "border-line-soft text-subtle"}`}>
            <x.icon size={14} className={x.n ? x.tone : ""} aria-hidden />
            <span className={x.n ? "text-fg" : ""}>{x.n}</span> {x.label}
          </Link>
        ))}
      </div>
      {!d.kpis.length && <EmptyState title="No posted transactions yet" body="Once capital receipts are verified and posted, consolidated liabilities appear here." action={<Link href="/admin/agreements/new" className="btn-primary">Create agreement</Link>} />}
      {d.kpis.map((k) => {
        const due = d.due.find((x) => x.currency === k.currency);
        const series = d.series.filter((s) => s.currency === k.currency);
        const fc = d.forecast.filter((s) => s.currency === k.currency);
        const ladder = d.ladder.filter((s) => s.currency === k.currency);
        const ageing = d.ageing.filter((s) => s.currency === k.currency);
        const conc = d.concentration.filter((s) => s.currency === k.currency);
        const ent = d.entities.filter((s) => s.currency === k.currency);
        return (
          <section key={k.currency} className="mb-10" aria-labelledby={`cur-${k.currency}`}>
            <h2 id={`cur-${k.currency}`} className="label mb-3">
              {k.currency} portfolio
            </h2>
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4 xl:grid-cols-6">
              <Kpi label="Capital received" value={k.capitalReceived} currency={k.currency} tone="cyan" href={`/admin/ledger?category=capital_receipt`} hint="Gross principal credited from verified capital receipts" />
              <Kpi label="Principal liability" value={k.principalOutstanding} currency={k.currency} tone="cyan" href="/admin/reports?report=borrowing_register" hint="Posted balance of investor principal payable" />
              <Kpi label="Accrued interest liability" value={k.interestPayable} currency={k.currency} tone="gold" href="/admin/reports?report=investor_liabilities" hint="Interest accrued in the ledger and not yet paid" />
              <Kpi label="Weighted borrowing cost" raw={k.weightedRate ? formatRate(k.weightedRate) : "—"} tone="violet" sub="Outstanding-weighted contractual rate" href="/admin/reports?report=borrowing_register" />
              <Kpi label="Overdue" value={k.overdueAmount} currency={k.currency} tone="rose" href="/admin/reports?report=overdue_ageing" sub={`incl. ${formatMoney(k.overdueInterest, k.currency, { compact: true })} interest`} />
              <Kpi label="Due next 30 days" value={due?.d30 ?? "0"} currency={k.currency} tone="emerald" href="/admin/reports?report=repayment_forecast&days=30" sub={`7d ${formatMoney(due?.d7 ?? "0", k.currency, { compact: true })} · 90d ${formatMoney(due?.d90 ?? "0", k.currency, { compact: true })}`} />
            </div>
            <div className="mt-4 grid gap-4 lg:grid-cols-3">
              <Card title="Capital received" subtitle="Actual, posted · monthly">
                <MoneyChart title="Capital received" currency={k.currency} data={series.map((s) => ({ month: s.month, capital: s.capital }))} series={[{ key: "capital", label: "Capital received" }]} drillHref="/admin/ledger?category=capital_receipt&month={x}" />
              </Card>
              <Card title="Interest accrued vs paid" subtitle="Actual, posted · monthly">
                <MoneyChart title="Interest" currency={k.currency} kind="line" data={series.map((s) => ({ month: s.month, accrued: s.interestAccrued, paid: s.interestPaid }))} series={[{ key: "accrued", label: "Accrued" }, { key: "paid", label: "Paid", color: "#E6B85C" }]} drillHref="/admin/ledger?category=interest_accrual&month={x}" />
              </Card>
              <Card title="Forecast obligations" subtitle="Contractual schedule · next 12 months (projected)">
                <MoneyChart title="Forecast" currency={k.currency} stacked rangeFilter={false} data={fc.map((s) => ({ month: s.month, principal: s.principal, interest: s.interest }))} series={[{ key: "principal", label: "Principal", projected: true }, { key: "interest", label: "Interest", color: "#E6B85C", projected: true }]} drillHref="/admin/reports?report=repayment_forecast&days=365" />
              </Card>
              <Card title="Maturity ladder" subtitle="Outstanding principal by time to maturity">
                <MoneyChart title="Maturity ladder" currency={k.currency} rangeFilter={false} xKey="bucket" data={ladder.map((l) => ({ bucket: l.bucket, outstanding: l.outstanding }))} series={[{ key: "outstanding", label: "Principal", color: "#A78BFA" }]} drillHref="/admin/reports?report=maturity_ladder" />
              </Card>
              <Card title="Overdue ageing">
                {ageing.length ? (
                  <MoneyChart title="Overdue ageing" currency={k.currency} rangeFilter={false} xKey="bucket" data={ageing.map((l) => ({ bucket: l.bucket, amount: l.amount }))} series={[{ key: "amount", label: "Unpaid", color: "#FB7185" }]} drillHref="/admin/reports?report=overdue_ageing" />
                ) : (
                  <p className="flex items-center gap-2 py-8 text-sm text-emerald"><StatusBadge status="paid" label="No overdue amounts" /></p>
                )}
              </Card>
              <Card title="Investor concentration" subtitle="Top investors by principal outstanding">
                <DonutChart title="Investor concentration" currency={k.currency} data={conc.map((c) => ({ name: c.legal_name, value: c.outstanding, id: c.investor_id }))} drillHref="/admin/investors/{id}" />
              </Card>
            </div>
            <div className="mt-4 grid gap-4 lg:grid-cols-2">
              <Card title="Entity / division breakdown">
                <table className="data-table">
                  <thead><tr><th>Entity</th><th className="text-right">Principal</th><th className="text-right">Interest payable</th></tr></thead>
                  <tbody>
                    {ent.map((e) => (
                      <tr key={e.code}><td>{e.code} <span className="text-xs text-muted">{e.name}</span></td><td className="num"><Money value={e.principal} currency={k.currency} /></td><td className="num"><Money value={e.interest} currency={k.currency} /></td></tr>
                    ))}
                  </tbody>
                </table>
              </Card>
              <Card title="Cash-flow coverage">
                {d.coverage && d.coverage.currency === k.currency ? (
                  <div className="space-y-2 text-sm">
                    <p className="text-3xl font-bold tabular-nums">{d.coverage.coverage ?? "—"}×</p>
                    <p className="text-muted">Cash {formatMoney(d.coverage.amount, k.currency)} (as of <DateText value={d.coverage.asOf} />, {d.coverage.source}) against 90-day contractual obligations of {formatMoney(d.coverage.obligations90, k.currency)}.</p>
                  </div>
                ) : (
                  <Notice tone="info" title="Not shown">Coverage is displayed only when a reliable cash position is recorded (Settings → Treasury). Contractual obligations and scenario forecasts are reported separately.</Notice>
                )}
              </Card>
            </div>
          </section>
        );
      })}
      <Card title="Coordinator portfolios" action={<Link href="/admin/coordinators" className="text-xs text-cyan">Manage</Link>}>
        <table className="data-table">
          <thead><tr><th>Coordinator</th><th className="text-right">Investors</th><th className="text-right">Primary portfolio</th><th className="text-right">Overdue items</th><th className="text-right">Open tickets</th></tr></thead>
          <tbody>
            {d.portfolios.map((p) => (
              <tr key={p.id}><td>{p.name}</td><td className="num">{p.investors}</td><td className="num"><Money value={p.outstanding} /></td><td className="num">{p.overdue ? <StatusBadge status="overdue" label={String(p.overdue)} /> : 0}</td><td className="num">{p.open_tickets}</td></tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}

export async function CoordinatorOverview({ actor }: { actor: Actor }) {
  const db = await getDb();
  const d = await coordinatorDashboard(db, actor);
  if (d.empty)
    return (
      <>
        <PageHeader title={`Welcome, ${actor.name.split(" ")[0]}`} />
        <EmptyState title="You have no assigned investors" body="An administrator will assign investors to you. Until then there is nothing to show — your portfolio, tasks and upcoming repayments will appear here once assigned." />
      </>
    );
  return (
    <>
      <PageHeader title="My portfolio" subtitle={<AsOf asOf={d.asOf} generatedAt={d.generatedAt} />} />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <Kpi label="Assigned investors" raw={String(d.counts.investors)} href="/coordinator/investors" tone="cyan" />
        <Kpi label="Tasks due (7 days)" raw={String(d.counts.tasks_due)} href="/coordinator/tasks" tone="gold" />
        <Kpi label="Open queries" raw={String(d.counts.queries)} href="/coordinator/queries" tone="violet" />
        <Kpi label="Document requests" raw={String(d.counts.doc_requests)} href="/coordinator/communication" tone="emerald" />
        <Kpi label="My pending approvals" raw={String(d.counts.my_pending)} tone="muted" sub="Drafts and payments awaiting admin" />
      </div>
      <div className="mt-4 grid grid-cols-2 gap-4 lg:grid-cols-4">
        {d.kpis.map((k) => (
          <Kpi key={k.currency} label={`Portfolio principal (${k.currency})`} value={k.principalOutstanding} currency={k.currency} sub={`Interest payable ${formatMoney(k.interestPayable, k.currency, { compact: true })} · overdue ${formatMoney(k.overdueAmount, k.currency, { compact: true })}`} tone={dec(k.overdueAmount).gt(0) ? "rose" : "cyan"} />
        ))}
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Card title="Upcoming & overdue repayments" subtitle="Next 30 days">
          {d.upcoming.length ? (
            <ul className="divide-y divide-line-soft text-sm">
              {d.upcoming.map((u) => (
                <li key={u.id} className="flex items-center justify-between gap-3 py-2">
                  <div className="min-w-0">
                    <Link href={`/coordinator/agreements/${u.agreement_id}`} className="font-medium text-cyan hover:underline">{u.code}</Link>
                    <p className="truncate text-xs text-muted">{u.investor} · due <DateText value={u.due_date} /></p>
                  </div>
                  <div className="text-right">
                    <Money value={u.amount} currency={u.currency} className="font-semibold" />
                    <div><StatusBadge status={u.status} /></div>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState title="No repayments due in the next 30 days" />
          )}
        </Card>
        <Card title="Expiring / maturing agreements" subtitle="Next 90 days">
          {d.maturing.length ? (
            <ul className="divide-y divide-line-soft text-sm">
              {d.maturing.map((m) => (
                <li key={m.id} className="flex items-center justify-between py-2">
                  <span>
                    <Link href={`/coordinator/agreements/${m.id}`} className="font-medium text-cyan hover:underline">{m.code}</Link> <span className="text-xs text-muted">· {m.investor}</span>
                  </span>
                  <DateText value={m.maturity_date} />
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState title="Nothing maturing soon" />
          )}
        </Card>
      </div>
    </>
  );
}

export async function PortalOverview({ actor, sp }: { actor: Actor; sp: SP }) {
  const db = await getDb();
  const investorId = actor.memberships[0]?.investorId;
  if (!investorId) return <EmptyState title="Your account is not linked to an investor yet" body="Please contact support." />;
  const asOf = sp1(sp.asOf) && isBizDate(sp1(sp.asOf)) ? sp1(sp.asOf)! : today();
  const [d, coordinators] = await Promise.all([investorDashboard(db, actor, investorId, asOf), coordinatorProfileFor(db, actor, investorId)]);
  const primary = coordinators.find((c) => c.role === "primary") ?? coordinators[0];
  return (
    <>
      <PageHeader title={`Welcome, ${actor.name.split(" ")[0]}`} subtitle={<AsOf asOf={d.asOf} generatedAt={d.generatedAt} note="actual amounts are posted and verified; projections are contractual estimates" />} actions={<AsOfPicker value={asOf} action="/portal/overview" />} />
      {d.agreements.some((a) => a.status === "pending_acceptance") && (
        <div className="mb-4">
          <Notice tone="warn" title="An agreement is waiting for your acceptance">
            {d.agreements.filter((a) => a.status === "pending_acceptance").map((a) => (
              <Link key={a.id} href={`/portal/agreements/${a.id}`} className="mr-3 text-cyan underline">Review {a.code}</Link>
            ))}
          </Notice>
        </div>
      )}
      {!d.kpis.length && <EmptyState title="No funding recorded yet" body="Once your capital contribution is verified, your balances, interest and repayments appear here." />}
      {d.kpis.map((k) => {
        const series = d.series.filter((s) => s.currency === k.currency);
        const fc = d.forecast.filter((s) => s.currency === k.currency);
        const ags = d.agreements.filter((a) => a.currency === k.currency);
        const progress = dec(k.capitalReceived).gt(0) ? Number(dec(k.principalRepaid).div(k.capitalReceived).times(100).toFixed(2)) : 0;
        return (
          <section key={k.currency} className="mb-10">
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <Kpi label="Total capital advanced" value={k.capitalReceived} currency={k.currency} tone="cyan" href="/portal/funding" hint="Lifetime verified capital contributions" />
              <Kpi label="Outstanding principal" value={k.principalOutstanding} currency={k.currency} tone="cyan" sub={`Active contracted ${formatMoney(k.activeContracted, k.currency, { compact: true })}`} href="/portal/agreements" />
              <Kpi label="Accrued unpaid interest" value={k.interestPayable} currency={k.currency} tone="gold" sub={`Accrued to date ${formatMoney(k.interestAccrued, k.currency, { compact: true })}`} href="/portal/interest" />
              <Kpi label="Total receipts" value={k.totalReceived} currency={k.currency} tone="emerald" sub={`Cash ${formatMoney(k.cashPaid, k.currency, { compact: true })} + tax withheld ${formatMoney(k.taxWithheld, k.currency, { compact: true })}`} href="/portal/repayments" />
              <Kpi label="Principal repaid" value={k.principalRepaid} currency={k.currency} tone="emerald" />
              <Kpi label="Interest paid (gross)" value={k.interestPaid} currency={k.currency} tone="gold" />
              <Kpi label="Overdue interest" value={k.overdueInterest} currency={k.currency} tone={dec(k.overdueInterest).gt(0) ? "rose" : "muted"} sub={dec(k.overdueAmount).gt(0) ? `Total overdue ${formatMoney(k.overdueAmount, k.currency)}` : "Nothing overdue"} />
              <Kpi
                label="Next repayment"
                value={d.next && d.next.currency === k.currency ? d.next.next_amount : "0"}
                currency={k.currency}
                tone="violet"
                sub={d.next && d.next.currency === k.currency ? <>On <DateText value={d.next.next_due} /> · {d.next.code}</> : "No upcoming instalments"}
              />
            </div>
            <div className="mt-4 grid gap-4 lg:grid-cols-3">
              <Card title="Contribution history" subtitle="Actual · monthly">
                <MoneyChart title="Contributions" currency={k.currency} data={series.map((s) => ({ month: s.month, capital: s.capital }))} series={[{ key: "capital", label: "Capital advanced" }]} drillHref="/portal/statements?month={x}" />
              </Card>
              <Card title="Interest accrued vs received" subtitle="Actual · monthly">
                <MoneyChart title="Interest" currency={k.currency} kind="area" data={series.map((s) => ({ month: s.month, accrued: s.interestAccrued, paid: s.interestPaid }))} series={[{ key: "accrued", label: "Accrued" }, { key: "paid", label: "Received (gross)", color: "#34D399" }]} drillHref="/portal/statements?month={x}" />
              </Card>
              <Card title="Principal repayments" subtitle="Actual · monthly">
                <MoneyChart title="Principal repayment" currency={k.currency} data={series.map((s) => ({ month: s.month, principal: s.principalRepaid }))} series={[{ key: "principal", label: "Principal repaid", color: "#34D399" }]} drillHref="/portal/repayments" />
              </Card>
              <Card title="Cash-flow forecast" subtitle="Contractual schedule · next 12 months (projected, not guaranteed)" className="lg:col-span-2">
                <MoneyChart title="Forecast" currency={k.currency} stacked rangeFilter={false} data={fc.map((s) => ({ month: s.month, principal: s.principal, interest: s.interest }))} series={[{ key: "principal", label: "Principal (projected)", projected: true }, { key: "interest", label: "Interest (projected)", color: "#E6B85C", projected: true }]} />
              </Card>
              <Card title="Allocation by agreement">
                <DonutChart title="Agreement allocation" currency={k.currency} data={ags.map((a) => ({ name: a.code, value: a.outstanding, id: a.id }))} drillHref="/portal/agreements/{id}" />
                <div className="mt-4"><ProgressBar value={progress} label="Principal repaid of capital advanced" /></div>
              </Card>
            </div>
            <Card title="Agreements" className="mt-4" padded={false}>
              <div className="table-wrap rounded-none border-0">
                <table className="data-table">
                  <thead><tr><th>Agreement</th><th>Status</th><th className="text-right">Rate</th><th>Maturity</th><th>Next due</th><th className="text-right">Outstanding</th></tr></thead>
                  <tbody>
                    {ags.map((a) => (
                      <tr key={a.id}>
                        <td><Link href={`/portal/agreements/${a.id}`} className="font-semibold text-cyan hover:underline">{a.code}</Link></td>
                        <td><StatusBadge status={a.status} label={STATUS_LABELS[a.status as AgreementStatus]} /></td>
                        <td className="num"><Rate value={a.rate} period={a.rate_period} /></td>
                        <td><DateText value={a.maturity_date} /></td>
                        <td>{a.next_due ? <><DateText value={a.next_due} /> · <Money value={a.next_amount} currency={a.currency} /></> : "—"}</td>
                        <td className="num"><Money value={a.outstanding} currency={a.currency} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          </section>
        );
      })}
      <div className="grid gap-4 md:grid-cols-2">
        <Card title="Your coordinator">
          {primary ? (
            <div className="text-sm">
              <p className="text-lg font-semibold">{primary.name}</p>
              <p className="text-muted">{primary.title ?? "Relationship coordinator"} · {humanize(primary.role)}</p>
              <p className="mt-2">{primary.email}{primary.phone && ` · ${primary.phone}`}</p>
              <Link href="/portal/coordinator" className="mt-3 inline-flex items-center gap-1 text-cyan">Message <ArrowRight size={14} /></Link>
            </div>
          ) : (
            <p className="text-sm text-muted">A coordinator will be assigned shortly.</p>
          )}
        </Card>
        <Card title="Support">
          <p className="text-sm">
            {d.openTickets ? <><StatusBadge status="open" label={`${d.openTickets} open`} /> ticket(s) in progress.</> : "No open support tickets."}
          </p>
          <Link href="/portal/support" className="mt-3 inline-flex items-center gap-1 text-sm text-cyan">Get help <ArrowRight size={14} /></Link>
        </Card>
      </div>
      <p className="mt-6 text-xs text-subtle">
        Investors Circle records lending agreements: principal, contractual interest, maturity and repayments. It does not represent equity ownership. Projected amounts are estimates under contractual terms and are not guaranteed returns.
      </p>
    </>
  );
}
