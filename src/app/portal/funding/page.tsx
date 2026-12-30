import Link from "next/link";
import { desc, eq, inArray, and } from "drizzle-orm";
import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { disbursements, fundingAgreements } from "@/db/schema";
import { listAgreements, STATUS_LABELS, type AgreementStatus } from "@/server/agreements";
import { DataTable, DateText, EmptyState, Money, PageHeader, StatusBadge, Card, Rate } from "@/components/ui";

export const metadata = { title: "My funding" };

export default async function Page() {
  const actor = await requireActor("user");
  const db = await getDb();
  const ids = actor.memberships.map((m) => m.investorId);
  const ags = await listAgreements(db, actor, { pageSize: 200 });
  const receipts = ids.length
    ? await db
        .select({ d: disbursements, code: fundingAgreements.code, currency: fundingAgreements.currency })
        .from(disbursements)
        .innerJoin(fundingAgreements, eq(fundingAgreements.id, disbursements.agreementId))
        .where(and(inArray(fundingAgreements.investorId, ids), eq(disbursements.status, "posted")))
        .orderBy(desc(disbursements.valueDate))
    : [];
  return (
    <>
      <PageHeader title="My funding" subtitle="Capital you have advanced under lending agreements, verified against bank evidence." />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Agreements" padded={false}>
          <div className="p-4">
            <DataTable basePath="/portal/funding" rows={ags.rows} rowKey={(r) => r.id} rowHref={(r) => `/portal/agreements/${r.id}`} empty={<EmptyState title="No agreements yet" />} columns={[{ key: "code", label: "Agreement" }, { key: "status", label: "Status", render: (r) => <StatusBadge status={r.status} label={STATUS_LABELS[r.status as AgreementStatus]} /> }, { key: "rate", label: "Rate", numeric: true, render: (r) => <Rate value={r.rate} period={r.ratePeriod} /> }, { key: "facilityAmount", label: "Contracted", numeric: true, render: (r) => <Money value={r.facilityAmount} currency={r.currency} /> }, { key: "outstanding", label: "Outstanding", numeric: true, render: (r) => <Money value={r.outstanding} currency={r.currency} /> }]} />
          </div>
        </Card>
        <Card title="Verified capital receipts" padded={false}>
          <div className="p-4">
            <DataTable basePath="/portal/funding" rows={receipts} rowKey={(r) => r.d.id} empty={<EmptyState title="No verified receipts yet" />} columns={[{ key: "code", label: "Agreement", render: (r) => <Link className="text-cyan" href={`/portal/agreements/${r.d.agreementId}`}>{r.code}</Link> }, { key: "tr", label: "Tranche", render: (r) => r.d.trancheRef }, { key: "date", label: "Value date", render: (r) => <DateText value={r.d.valueDate} /> }, { key: "ref", label: "Bank ref", render: (r) => r.d.bankReference }, { key: "gross", label: "Gross principal", numeric: true, render: (r) => <Money value={r.d.grossAmount} currency={r.currency} /> }, { key: "net", label: "Net cash", numeric: true, render: (r) => <Money value={r.d.netAmount} currency={r.currency} /> }]} />
          </div>
        </Card>
      </div>
    </>
  );
}
