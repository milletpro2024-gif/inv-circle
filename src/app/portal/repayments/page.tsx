import Link from "next/link";
import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { listPayments, paymentAllocationsFor } from "@/server/payments";
import { DataTable, DateText, EmptyState, Money, PageHeader, StatusBadge, humanize } from "@/components/ui";

export const metadata = { title: "Repayments" };

export default async function Page() {
  const actor = await requireActor("user");
  const db = await getDb();
  const rows = await listPayments(db, actor);
  const withAlloc = await Promise.all(rows.map(async (r) => ({ ...r, alloc: await paymentAllocationsFor(db, r.p.id) })));
  return (
    <>
      <PageHeader title="Repayments received" subtitle="Verified repayments to you, showing cash received, tax withheld on your behalf and how each payment was allocated." />
      <DataTable
        caption="Repayments"
        basePath="/portal/repayments"
        rows={withAlloc}
        rowKey={(x) => x.p.id}
        empty={<EmptyState title="No repayments yet" body="Verified repayments appear here with a receipt reference." />}
        columns={[
          { key: "date", label: "Date", render: (x) => <DateText value={x.p.paymentDate} /> },
          { key: "code", label: "Receipt", render: (x) => x.p.code },
          { key: "agr", label: "Agreement", render: (x) => <Link className="text-cyan" href={`/portal/agreements/${x.p.agreementId}`}>{x.agreementCode}</Link> },
          { key: "utr", label: "UTR", render: (x) => x.p.utr },
          { key: "cash", label: "Cash received", numeric: true, render: (x) => <Money value={x.p.cashAmount} currency={x.p.currency} /> },
          { key: "tds", label: "Tax withheld", numeric: true, render: (x) => <Money value={x.p.tdsAmount} currency={x.p.currency} /> },
          { key: "alloc", label: "Allocation", render: (x) => <span className="text-xs">{x.alloc.filter((a) => a.a.component !== "tds").map((a) => `${humanize(a.a.component)} ${a.a.amount}${a.seq ? ` (#${a.seq})` : ""}`).join(" · ")}</span> },
          { key: "status", label: "Status", render: (x) => <StatusBadge status={x.p.status} /> },
        ]}
      />
    </>
  );
}
