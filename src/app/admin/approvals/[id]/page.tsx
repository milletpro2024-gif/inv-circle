import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { getApproval, ACTION_LABELS, type ApprovalAction } from "@/server/approvals";
import { isAppError } from "@/server/errors";
import { Card, DL, Money, Notice, PageHeader, StatusBadge, humanize } from "@/components/ui";
import { ActionForm, InlineAction, SelectField, TextArea } from "@/components/forms";
import { cancelApprovalAction, decideAction } from "@/app/actions/ops";
import { formatDateTime } from "@/domain/dates";

export const metadata = { title: "Approval request" };

function flatten(v: unknown, prefix = ""): [string, string][] {
  if (v === null || v === undefined) return [];
  if (typeof v !== "object") return [[prefix, String(v)]];
  if (Array.isArray(v)) {
    if (v.every((x) => typeof x !== "object")) return [[prefix, v.join(", ")]];
    return v.flatMap((x, i) => flatten(x, `${prefix}[${i + 1}]`));
  }
  return Object.entries(v as Record<string, unknown>)
    .filter(([k]) => !/Enc$|^parts$/.test(k))
    .flatMap(([k, x]) => flatten(x, prefix ? `${prefix}.${k}` : k));
}

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor("admin");
  const { id } = await params;
  const db = await getDb();
  let d: Awaited<ReturnType<typeof getApproval>>;
  try {
    d = await getApproval(db, actor, id);
  } catch (e) {
    if (isAppError(e)) notFound();
    throw e;
  }
  const r = d.r;
  const before = new Map(flatten(r.before));
  const after = flatten(r.after);
  const keys = [...new Set([...before.keys(), ...after.map(([k]) => k)])].sort();
  const afterMap = new Map(after);
  const isMaker = r.makerId === actor.userId;
  const alreadyApproved = d.actions.some((a) => a.a.actorId === actor.userId && a.a.decision === "approve");
  return (
    <>
      <PageHeader
        title={`${r.code} · ${ACTION_LABELS[r.action as ApprovalAction] ?? r.action}`}
        subtitle={<span className="flex items-center gap-2"><StatusBadge status={r.status} /> {r.approvalsCount}/{r.requiredApprovals} approvals · submitted by {d.makerName} on {formatDateTime(r.createdAt)}</span>}
        crumbs={[{ href: "/admin/approvals", label: "Approvals" }]}
        actions={r.agreementId ? <Link href={`/admin/agreements/${r.agreementId}`} className="btn-secondary">Open agreement</Link> : r.investorId ? <Link href={`/admin/investors/${r.investorId}`} className="btn-secondary">Open investor</Link> : undefined}
      />
      {r.applyError && <div className="mb-4"><Notice tone="error" title="Last approval attempt failed">{r.applyError}</Notice></div>}
      {(r.after as { backdated?: boolean })?.backdated && <div className="mb-4"><Notice tone="warn" title="Backdated entry">The effective date is in the past. Verify the evidence and the impact on accruals before approving.</Notice></div>}
      <div className="grid gap-6 lg:grid-cols-[1.6fr_1fr]">
        <Card title="Exact change requested" subtitle="Before → after values, as submitted (immutable)">
          <DL cols={3} items={[["Investor", d.investorName], ["Amount", r.amount ? <Money key="a" value={r.amount} currency={r.currency ?? "INR"} /> : "—"], ["Target", `${humanize(r.targetType)}${r.targetVersion ? ` v${r.targetVersion}` : ""}`], ["Reason", r.reason]]} />
          <div className="table-wrap mt-4 max-h-[55vh]">
            <table className="data-table text-xs">
              <thead><tr><th>Field</th>{before.size > 0 && <th>Before</th>}<th>{before.size > 0 ? "After" : "Value"}</th></tr></thead>
              <tbody>
                {keys.map((k) => {
                  const b = before.get(k);
                  const a = afterMap.get(k);
                  const changed = b !== a && before.size > 0;
                  return (
                    <tr key={k}>
                      <td className="font-mono text-muted">{k}</td>
                      {before.size > 0 && <td className="break-all">{b ?? "—"}</td>}
                      <td className={`break-all ${changed ? "font-semibold text-gold" : "text-fg"}`}>{a ?? "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {r.proofDocumentIds.length > 0 && (
            <p className="mt-3 text-sm">Proof: {r.proofDocumentIds.map((pid) => <a key={pid} className="mr-2 text-cyan underline" href={`/api/v1/documents/${pid}/download`}>document</a>)}</p>
          )}
        </Card>
        <div className="space-y-6">
          {r.status === "pending" && !isMaker && !alreadyApproved && (
            <Card title="Your decision">
              <ActionForm action={decideAction} submitLabel="Record decision" review reviewNote="Approving applies the change immediately once all required approvals are in.">
                <input type="hidden" name="requestId" value={r.id} />
                <SelectField label="Decision" name="decision" required defaultValue="approve" options={[{ value: "approve", label: "Approve" }, { value: "reject", label: "Reject" }]} />
                <TextArea label="Comment (required to reject)" name="comment" rows={3} />
              </ActionForm>
            </Card>
          )}
          {r.status === "pending" && isMaker && (
            <Card title="You are the maker">
              <p className="mb-3 text-sm text-muted">Another authorised checker must decide this request.</p>
              <InlineAction action={cancelApprovalAction} hidden={{ requestId: r.id, reason: "Withdrawn by maker" }} confirm="Withdraw this request?" className="btn-danger">Withdraw request</InlineAction>
            </Card>
          )}
          {r.status === "pending" && alreadyApproved && <Notice tone="info">You have approved; waiting for another checker.</Notice>}
          <Card title="History">
            <ol className="space-y-3 text-sm">
              {d.actions.map((a) => (
                <li key={a.a.id}>
                  <p className="flex items-center gap-2"><StatusBadge status={a.a.decision === "approve" ? "approved" : a.a.decision === "reject" ? "rejected" : a.a.decision === "cancel" ? "cancelled" : "pending"} label={humanize(a.a.decision)} /> <span className="font-medium">{a.actorName}</span></p>
                  <p className="text-xs text-muted">{formatDateTime(a.a.createdAt)}{a.a.comment && ` · ${a.a.comment}`}</p>
                </li>
              ))}
            </ol>
          </Card>
        </div>
      </div>
    </>
  );
}
