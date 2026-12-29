import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { listApprovals, ACTION_LABELS, type ApprovalAction } from "@/server/approvals";
import { DataTable, EmptyState, Money, PageHeader, StatusBadge, Tabs, sp1 } from "@/components/ui";
import { formatDateTime } from "@/domain/dates";

export const metadata = { title: "Approvals" };

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("admin");
  const sp = await searchParams;
  const tab = sp1(sp.tab) ?? "pending";
  const db = await getDb();
  const all = await listApprovals(db, actor, { status: tab === "pending" ? "pending" : undefined, mine: tab === "mine" });
  const rows = tab === "pending" ? all.filter((x) => x.r.makerId !== actor.userId) : all;
  return (
    <>
      <PageHeader title="Approvals" subtitle="Maker-checker queue. You cannot approve your own requests; posting happens only when all required approvals are complete and the underlying record is unchanged." />
      <Tabs base="/admin/approvals" active={tab} tabs={[{ key: "pending", label: "Awaiting me" }, { key: "mine", label: "Submitted by me" }, { key: "all", label: "All" }]} />
      <DataTable
        caption="Approval requests"
        basePath="/admin/approvals"
        sp={sp}
        rows={rows}
        rowKey={(x) => x.r.id}
        rowHref={(x) => `/admin/approvals/${x.r.id}`}
        empty={<EmptyState title={tab === "pending" ? "Nothing awaiting your approval" : "No requests"} />}
        columns={[
          { key: "code", label: "Request", render: (x) => x.r.code },
          { key: "action", label: "Action", render: (x) => ACTION_LABELS[x.r.action as ApprovalAction] ?? x.r.action },
          { key: "investor", label: "Investor", render: (x) => x.investorName ?? "—" },
          { key: "amount", label: "Amount", numeric: true, render: (x) => (x.r.amount ? <Money value={x.r.amount} currency={x.r.currency ?? "INR"} /> : "—") },
          { key: "maker", label: "Maker", render: (x) => x.makerName },
          { key: "progress", label: "Approvals", render: (x) => `${x.r.approvalsCount}/${x.r.requiredApprovals}` },
          { key: "status", label: "Status", render: (x) => <StatusBadge status={x.r.status} /> },
          { key: "created", label: "Submitted", render: (x) => formatDateTime(x.r.createdAt) },
        ]}
      />
    </>
  );
}
