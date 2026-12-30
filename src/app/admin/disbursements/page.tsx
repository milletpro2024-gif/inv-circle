import Link from "next/link";
import { and, asc, desc, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { disbursements, fundingAgreements, investors } from "@/db/schema";
import { investorScopeSql } from "@/server/rbac";
import { Card, DataTable, DateText, EmptyState, Money, PageHeader, StatusBadge } from "@/components/ui";

export const metadata = { title: "Disbursements" };

export default async function Page() {
  const actor = await requireActor("admin");
  const db = await getDb();
  const scope = await investorScopeSql(db, actor, fundingAgreements.investorId);
  const rows = await db
    .select({ d: disbursements, code: fundingAgreements.code, currency: fundingAgreements.currency, investor: investors.legalName })
    .from(disbursements)
    .innerJoin(fundingAgreements, eq(fundingAgreements.id, disbursements.agreementId))
    .innerJoin(investors, eq(investors.id, fundingAgreements.investorId))
    .where(scope)
    .orderBy(desc(disbursements.valueDate))
    .limit(300);
  const awaiting = await db
    .select({ id: fundingAgreements.id, code: fundingAgreements.code, currency: fundingAgreements.currency, facility: fundingAgreements.facilityAmount, start: fundingAgreements.startDate, investor: investors.legalName })
    .from(fundingAgreements)
    .innerJoin(investors, eq(investors.id, fundingAgreements.investorId))
    .where(and(eq(fundingAgreements.status, "funding_pending"), scope))
    .orderBy(asc(fundingAgreements.code));
  return (
    <>
      <PageHeader title="Disbursements (capital receipts)" subtitle="Capital received from investors under signed agreements, including additional tranches. Each receipt is posted after a second admin approves it." />
      {awaiting.length > 0 && (
        <Card title="Awaiting capital receipt" subtitle="Signed agreements with no receipt recorded yet" className="mb-6" padded={false}>
          <ul className="divide-y divide-line-soft">
            {awaiting.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm">
                <span>
                  <Link className="font-semibold text-cyan" href={`/admin/agreements/${a.id}`}>{a.code}</Link>
                  <span className="ml-2 text-fg-2">{a.investor}</span>
                  <span className="ml-2 text-muted">
                    <Money value={a.facility} currency={a.currency} /> · from <DateText value={a.start} />
                  </span>
                </span>
                <Link className="btn-primary" href={`/admin/agreements/${a.id}?tab=actions#record-receipt`}>
                  Record receipt
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <DataTable
        caption="Capital receipts"
        basePath="/admin/disbursements"
        rows={rows}
        rowKey={(x) => x.d.id}
        empty={<EmptyState title="No capital receipts yet" />}
        columns={[
          { key: "code", label: "Agreement", nowrap: true, render: (x) => <Link className="font-semibold text-cyan" href={`/admin/agreements/${x.d.agreementId}`}>{x.code}</Link> },
          { key: "inv", label: "Investor", className: "min-w-[10rem]", render: (x) => x.investor },
          { key: "tr", label: "Tranche", hideBelow: "2xl", render: (x) => x.d.trancheRef },
          { key: "date", label: "Value date", nowrap: true, render: (x) => <DateText value={x.d.valueDate} /> },
          { key: "ref", label: "Bank ref", hideBelow: "xl", render: (x) => x.d.bankReference },
          { key: "gross", label: "Gross", numeric: true, hideBelow: "xl", render: (x) => <Money value={x.d.grossAmount} currency={x.currency} /> },
          { key: "disc", label: "Discount", numeric: true, hideBelow: "2xl", render: (x) => <Money value={x.d.discountAmount} currency={x.currency} /> },
          { key: "net", label: "Net cash", numeric: true, render: (x) => <Money value={x.d.netAmount} currency={x.currency} /> },
          { key: "status", label: "Status", nowrap: true, render: (x) => x.d.status === "pending_approval" && x.d.approvalRequestId ? <Link href={`/admin/approvals/${x.d.approvalRequestId}`}><StatusBadge status={x.d.status} /></Link> : <StatusBadge status={x.d.status} /> },
        ]}
      />
    </>
  );
}
