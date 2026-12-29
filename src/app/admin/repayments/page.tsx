import Link from "next/link";
import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { listPayments } from "@/server/payments";
import { DataTable, DateText, EmptyState, Money, PageHeader, StatusBadge, Tabs, sp1 } from "@/components/ui";

export const metadata = { title: "Repayments" };

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("admin");
  const sp = await searchParams;
  const tab = sp1(sp.tab) ?? "all";
  const db = await getDb();
  const rows = await listPayments(db, actor, { status: tab === "all" ? undefined : tab });
  return (
    <>
      <PageHeader title="Repayments" subtitle="Record actual payments from an agreement's Actions tab. Each payment is verified by a checker against bank evidence before posting." actions={<Link className="btn-primary" href="/admin/agreements?status=live">Record repayment</Link>} />
      <Tabs base="/admin/repayments" active={tab} tabs={[{ key: "all", label: "All" }, { key: "pending_approval", label: "Pending verification" }, { key: "posted", label: "Posted" }, { key: "rejected", label: "Rejected" }, { key: "reversed", label: "Reversed" }]} />
      <DataTable
        caption="Payments"
        basePath="/admin/repayments"
        sp={sp}
        rows={rows}
        rowKey={(x) => x.p.id}
        empty={<EmptyState title="No payments" />}
        columns={[
          { key: "code", label: "Payment", render: (x) => x.p.approvalRequestId && x.p.status === "pending_approval" ? <Link className="font-semibold text-cyan" href={`/admin/approvals/${x.p.approvalRequestId}`}>{x.p.code}</Link> : <span className="font-semibold">{x.p.code}</span> },
          { key: "agr", label: "Agreement", render: (x) => <Link className="text-cyan" href={`/admin/agreements/${x.p.agreementId}?tab=transactions`}>{x.agreementCode}</Link> },
          { key: "inv", label: "Investor", render: (x) => x.investorName },
          { key: "date", label: "Date", render: (x) => <DateText value={x.p.paymentDate} /> },
          { key: "utr", label: "UTR", render: (x) => x.p.utr },
          { key: "cash", label: "Cash", numeric: true, render: (x) => <Money value={x.p.cashAmount} currency={x.p.currency} /> },
          { key: "tds", label: "TDS", numeric: true, render: (x) => <Money value={x.p.tdsAmount} currency={x.p.currency} /> },
          { key: "by", label: "Submitted by", render: (x) => x.submittedByName },
          { key: "status", label: "Status", render: (x) => <StatusBadge status={x.p.status} /> },
          { key: "recon", label: "Bank match", render: (x) => (x.p.status === "posted" ? <StatusBadge status={x.p.reconciliationStatus} /> : "—") },
        ]}
      />
    </>
  );
}
