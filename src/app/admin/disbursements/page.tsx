import Link from "next/link";
import { desc, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { disbursements, fundingAgreements, investors } from "@/db/schema";
import { investorScopeSql } from "@/server/rbac";
import { DataTable, DateText, EmptyState, Money, PageHeader, StatusBadge } from "@/components/ui";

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
  return (
    <>
      <PageHeader title="Disbursements (capital receipts)" subtitle="Capital received from investors under signed agreements, including additional tranches. Record new receipts from an agreement's Actions tab." actions={<Link className="btn-primary" href="/admin/agreements?status=funding_pending">Agreements awaiting funding</Link>} />
      <DataTable
        caption="Capital receipts"
        basePath="/admin/disbursements"
        rows={rows}
        rowKey={(x) => x.d.id}
        empty={<EmptyState title="No capital receipts yet" />}
        columns={[
          { key: "code", label: "Agreement", render: (x) => <Link className="font-semibold text-cyan" href={`/admin/agreements/${x.d.agreementId}`}>{x.code}</Link> },
          { key: "inv", label: "Investor", render: (x) => x.investor },
          { key: "tr", label: "Tranche", render: (x) => x.d.trancheRef },
          { key: "date", label: "Value date", render: (x) => <DateText value={x.d.valueDate} /> },
          { key: "ref", label: "Bank ref", render: (x) => x.d.bankReference },
          { key: "gross", label: "Gross", numeric: true, render: (x) => <Money value={x.d.grossAmount} currency={x.currency} /> },
          { key: "disc", label: "Discount", numeric: true, render: (x) => <Money value={x.d.discountAmount} currency={x.currency} /> },
          { key: "net", label: "Net cash", numeric: true, render: (x) => <Money value={x.d.netAmount} currency={x.currency} /> },
          { key: "status", label: "Status", render: (x) => x.d.status === "pending_approval" && x.d.approvalRequestId ? <Link href={`/admin/approvals/${x.d.approvalRequestId}`}><StatusBadge status={x.d.status} /></Link> : <StatusBadge status={x.d.status} /> },
        ]}
      />
    </>
  );
}
