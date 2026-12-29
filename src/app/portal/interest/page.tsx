import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { investorDashboard } from "@/server/dashboards";
import { previewTermsAction } from "@/app/actions/ops";
import { TermsBuilder } from "@/components/terms-builder";
import { MoneyChart } from "@/components/charts";
import { Card, Kpi, PageHeader, Rate, Section, AsOf } from "@/components/ui";
import { formatMoney } from "@/domain/money";

export const metadata = { title: "Interest" };

export default async function Page() {
  const actor = await requireActor("user");
  const db = await getDb();
  const investorId = actor.memberships[0]?.investorId;
  const d = investorId ? await investorDashboard(db, actor, investorId) : null;
  return (
    <>
      <PageHeader title="Interest" subtitle={d ? <AsOf asOf={d.asOf} generatedAt={d.generatedAt} /> : undefined} />
      {d?.kpis.map((k) => (
        <div key={k.currency} className="mb-6 space-y-4">
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <Kpi label="Interest accrued to date" value={k.interestAccrued} currency={k.currency} tone="gold" hint="Recognised in the ledger through the last accrual run" />
            <Kpi label="Interest paid (gross)" value={k.interestPaid} currency={k.currency} tone="emerald" />
            <Kpi label="Accrued unpaid" value={k.interestPayable} currency={k.currency} tone="cyan" />
            <Kpi label="Tax withheld" value={k.taxWithheld} currency={k.currency} tone="muted" sub="Deducted on your behalf; see certificates under Documents" />
          </div>
          <Card title={`Monthly interest (${k.currency})`} subtitle="Actual accrual vs actual receipts">
            <MoneyChart title="Monthly interest" currency={k.currency} data={d.series.filter((s) => s.currency === k.currency).map((s) => ({ month: s.month, accrued: s.interestAccrued, paid: s.interestPaid }))} series={[{ key: "accrued", label: "Accrued" }, { key: "paid", label: "Received", color: "#34D399" }]} drillHref="/portal/statements?month={x}" />
          </Card>
          <Card title="Contractual rates by agreement">
            <ul className="divide-y divide-line-soft text-sm">
              {d.agreements.filter((a) => a.currency === k.currency).map((a) => (
                <li key={a.id} className="flex justify-between py-2"><span>{a.code}</span><span><Rate value={a.rate} /> · outstanding {formatMoney(a.outstanding, a.currency)}</span></li>
              ))}
            </ul>
          </Card>
        </div>
      ))}
      <Section title="Interest simulator">
        <p className="mb-4 text-sm text-muted">Explore how method, rate, dates and repayment structure affect interest. Simulations are calculated by the same engine as your agreements but are never posted and do not change any agreement.</p>
        <TermsBuilder mode="simulate" preview={previewTermsAction} />
      </Section>
    </>
  );
}
