import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { reconciliationOverview } from "@/server/reconciliation";
import { listEntities } from "@/server/investors";
import { Card, DataTable, DateText, EmptyState, Money, PageHeader, StatusBadge, Tabs, sp1 } from "@/components/ui";
import { ActionForm, Field, SelectField } from "@/components/forms";
import { ignoreItemAction, importStatementAction, manualMatchAction } from "@/app/actions/ops";
import { formatDateTime } from "@/domain/dates";

export const metadata = { title: "Reconciliation" };

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("admin");
  const sp = await searchParams;
  const tab = sp1(sp.tab) ?? "exceptions";
  const db = await getDb();
  const [ov, entities] = await Promise.all([reconciliationOverview(db, actor), listEntities(db)]);
  const items = tab === "exceptions" ? ov.items.filter((i) => ["unmatched", "partial"].includes(i.status)) : ov.items;
  return (
    <>
      <PageHeader title="Bank reconciliation" subtitle="Import bank statements; lines are matched to posted repayments (debits) and capital receipts (credits) by UTR and amount. Unmatched, partial and split items stay open for review." />
      <div className="mb-6 grid gap-6 lg:grid-cols-2">
        <Card title="Import bank statement (CSV)" subtitle="Columns: date, description, reference/UTR, debit, credit. Each row is validated individually.">
          <ActionForm action={importStatementAction} submitLabel="Import & auto-match" guardUnsaved={false}>
            <SelectField label="Bank account / entity" name="entityId" required options={entities.map((e) => ({ value: e.id, label: `${e.code} — ${e.name}` }))} />
            <label className="flex flex-col gap-1"><span className="label">CSV file (max 2 MB)</span><input type="file" name="file" accept=".csv,text/csv" required className="input" /></label>
          </ActionForm>
        </Card>
        <Card title="Recent imports">
          {ov.imports.length ? (
            <ul className="space-y-2 text-sm">{ov.imports.map((i) => <li key={i.id} className="flex justify-between"><span>{i.filename}</span><span className="text-muted">{i.acceptedCount}/{i.rowCount} rows · {formatDateTime(i.createdAt)}</span></li>)}</ul>
          ) : (
            <p className="text-sm text-muted">No imports yet.</p>
          )}
          <p className="mt-3 text-xs text-subtle">{ov.unreconciledPayments.length} posted payment(s) not yet matched to a bank line.</p>
        </Card>
      </div>
      <Tabs base="/admin/reconciliation" active={tab} tabs={[{ key: "exceptions", label: "Exceptions", count: ov.items.filter((i) => ["unmatched", "partial"].includes(i.status)).length }, { key: "all", label: "All lines", count: ov.items.length }, { key: "payments", label: "Unmatched payments", count: ov.unreconciledPayments.length }]} />
      {tab !== "payments" ? (
        <DataTable
          caption="Bank lines"
          basePath="/admin/reconciliation"
          sp={sp}
          rows={items}
          rowKey={(i) => i.id}
          empty={<EmptyState title="No open exceptions" />}
          columns={[
            { key: "date", label: "Date", render: (i) => <DateText value={i.txnDate} /> },
            { key: "dir", label: "Dr/Cr", render: (i) => (i.direction === "debit" ? "Debit (out)" : "Credit (in)") },
            { key: "amt", label: "Amount", numeric: true, render: (i) => <Money value={i.amount} currency={i.currency} /> },
            { key: "ref", label: "Reference", render: (i) => i.reference ?? "—" },
            { key: "desc", label: "Description", render: (i) => <span className="line-clamp-2">{i.description}</span> },
            { key: "status", label: "Status", render: (i) => <StatusBadge status={i.status} /> },
            { key: "matched", label: "Matched", numeric: true, render: (i) => <Money value={i.matchedAmount} currency={i.currency} /> },
            {
              key: "act",
              label: "Review",
              render: (i) =>
                ["unmatched", "partial"].includes(i.status) ? (
                  <details className="text-xs">
                    <summary className="cursor-pointer text-cyan">Resolve…</summary>
                    <div className="mt-2 w-72 space-y-3">
                      <ActionForm action={manualMatchAction} submitLabel="Match" guardUnsaved={false}>
                        <input type="hidden" name="itemId" value={i.id} />
                        <label className="flex flex-col gap-1"><span className="label">Payments</span>
                          <select name="paymentIds" multiple className="input h-24">
                            {ov.unreconciledPayments.filter((p) => p.p.entityId === i.entityId).map((p) => <option key={p.p.id} value={p.p.id}>{p.p.code} · {p.agreementCode} · {p.p.cashAmount} · {p.p.utr}</option>)}
                          </select>
                        </label>
                        <Field label="Note" name="note" />
                      </ActionForm>
                      <ActionForm action={ignoreItemAction} submitLabel="Exclude line" guardUnsaved={false} submitClassName="btn-secondary">
                        <input type="hidden" name="itemId" value={i.id} />
                        <Field label="Reason" name="note" required />
                      </ActionForm>
                    </div>
                  </details>
                ) : (
                  i.note ?? ""
                ),
            },
          ]}
        />
      ) : (
        <DataTable
          caption="Unmatched payments"
          basePath="/admin/reconciliation"
          rows={ov.unreconciledPayments}
          rowKey={(p) => p.p.id}
          empty={<EmptyState title="All posted payments are matched" />}
          columns={[
            { key: "code", label: "Payment", render: (p) => p.p.code },
            { key: "agr", label: "Agreement", render: (p) => p.agreementCode },
            { key: "date", label: "Date", render: (p) => <DateText value={p.p.paymentDate} /> },
            { key: "utr", label: "UTR", render: (p) => p.p.utr },
            { key: "cash", label: "Cash", numeric: true, render: (p) => <Money value={p.p.cashAmount} currency={p.p.currency} /> },
            { key: "st", label: "Status", render: (p) => <StatusBadge status={p.p.reconciliationStatus} /> },
          ]}
        />
      )}
    </>
  );
}
