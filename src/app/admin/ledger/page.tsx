import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { journalEntries, fundingAgreements } from "@/db/schema";
import { CATEGORY_LABELS, entryWithLines, trialBalance, unbalancedEntries, CHART } from "@/server/ledger";
import { verifyAuditChain } from "@/server/audit";
import { Card, DataTable, DateText, EmptyState, Notice, PageHeader, SelectFilter, StatusBadge, Tabs, sp1 } from "@/components/ui";
import { formatMoney, sum } from "@/domain/money";
import { addMonths, formatDateTime } from "@/domain/dates";
import Link from "next/link";

export const metadata = { title: "Ledger" };

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("admin");
  const sp = await searchParams;
  const db = await getDb();
  const tab = sp1(sp.tab) ?? "journal";
  const month = sp1(sp.month);
  const conds = [];
  if (sp1(sp.category)) conds.push(eq(journalEntries.category, sp1(sp.category)!));
  if (month) conds.push(gte(journalEntries.effectiveDate, `${month}-01`), lte(journalEntries.effectiveDate, addMonths(`${month}-01`, 1)));
  if (!actor.allEntities) conds.push(actor.entityIds.length ? sql`${journalEntries.entityId} in (${sql.join(actor.entityIds.map((x) => sql`${x}`), sql`, `)})` : sql`false`);
  const entries = await db
    .select({ e: journalEntries, code: fundingAgreements.code, total: sql<string>`(select coalesce(sum(debit),0)::text from journal_lines l where l.entry_id = "journal_entries"."id")` })
    .from(journalEntries)
    .leftJoin(fundingAgreements, eq(fundingAgreements.id, journalEntries.agreementId))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(journalEntries.entryNo))
    .limit(300);
  const selected = sp1(sp.entry) ? await entryWithLines(db, sp1(sp.entry)!) : null;
  const tb = tab === "trial" ? await trialBalance(db, { asOf: sp1(sp.asOf), entityIds: actor.allEntities ? undefined : actor.entityIds }) : [];
  const integrity = tab === "integrity" ? { unbalanced: await unbalancedEntries(db), audit: await verifyAuditChain(db) } : null;
  return (
    <>
      <PageHeader title="Ledger" subtitle="Immutable double-entry journal — the authoritative source of posted values. Corrections are reversals or approved adjustments." />
      <Tabs base="/admin/ledger" active={tab} tabs={[{ key: "journal", label: "Journal" }, { key: "trial", label: "Trial balance" }, { key: "integrity", label: "Integrity checks" }]} />
      {tab === "journal" && (
        <div className="grid gap-6 xl:grid-cols-[1.6fr_1fr]">
          <div>
            <form method="get" className="mb-4 flex flex-wrap items-end gap-2">
              <SelectFilter name="category" label="Category" value={sp1(sp.category)} options={Object.entries(CATEGORY_LABELS).map(([value, label]) => ({ value, label }))} />
              <label className="flex flex-col gap-1"><span className="label">Month</span><input type="month" name="month" defaultValue={month} className="input" /></label>
              <button className="btn-secondary">Filter</button>
              <a className="btn-ghost" href={`/api/v1/reports/journal/export?format=csv${month ? `&from=${month}-01&to=${addMonths(`${month}-01`, 1)}` : ""}`}>Export</a>
            </form>
            <DataTable
              caption="Journal entries"
              basePath="/admin/ledger"
              sp={sp}
              rows={entries}
              rowKey={(x) => x.e.id}
              empty={<EmptyState title="No entries" />}
              columns={[
                { key: "no", label: "#", render: (x) => <Link className="font-semibold text-cyan" href={`/admin/ledger?entry=${x.e.id}${sp1(sp.category) ? `&category=${sp1(sp.category)}` : ""}`}>{x.e.entryNo}</Link> },
                { key: "date", label: "Effective", render: (x) => <DateText value={x.e.effectiveDate} /> },
                { key: "cat", label: "Category", render: (x) => CATEGORY_LABELS[x.e.category] ?? x.e.category },
                { key: "agr", label: "Agreement", render: (x) => (x.code ? <Link className="text-cyan" href={`/admin/agreements/${x.e.agreementId}`}>{x.code}</Link> : "—") },
                { key: "desc", label: "Description", render: (x) => <span className="line-clamp-2">{x.e.description}</span> },
                { key: "amt", label: "Amount", numeric: true, render: (x) => formatMoney(x.total, x.e.currency) },
                { key: "flags", label: "", render: (x) => (x.e.reversedById ? <StatusBadge status="reversed" /> : x.e.reversalOfId ? <StatusBadge status="superseded" label="Reversal" /> : null) },
              ]}
            />
          </div>
          <Card title={selected ? `Entry #${selected.entryNo}` : "Entry detail"} className="xl:sticky xl:top-20 xl:self-start">
            {selected ? (
              <div className="space-y-3 text-sm">
                <p className="text-fg-2">{selected.description}</p>
                <p className="text-xs text-muted">Effective {selected.effectiveDate} · posted {selected.postingDate} · {selected.currency} · key <code>{selected.postingKey}</code></p>
                <p className="text-xs text-muted">Ref {selected.reference ?? "—"} · method {selected.paymentMethod ?? "—"} · created {formatDateTime(selected.createdAt)}</p>
                <table className="data-table text-xs">
                  <thead><tr><th>Account</th><th className="text-right">Debit</th><th className="text-right">Credit</th></tr></thead>
                  <tbody>
                    {selected.lines.map((l) => (
                      <tr key={l.id}><td>{l.accountCode} {CHART.find((c) => c.code === l.accountCode)?.name}<span className="block text-subtle">{l.memo}</span></td><td className="num">{Number(l.debit) ? formatMoney(l.debit, l.currency) : ""}</td><td className="num">{Number(l.credit) ? formatMoney(l.credit, l.currency) : ""}</td></tr>
                    ))}
                    <tr className="font-semibold"><td>Total</td><td className="num">{formatMoney(sum(selected.lines.map((l) => l.debit)).toFixed(2), selected.currency)}</td><td className="num">{formatMoney(sum(selected.lines.map((l) => l.credit)).toFixed(2), selected.currency)}</td></tr>
                  </tbody>
                </table>
                {selected.agreementId && <Link href={`/admin/agreements/${selected.agreementId}?tab=transactions`} className="text-cyan">Reverse from the agreement page →</Link>}
              </div>
            ) : (
              <p className="text-sm text-muted">Select an entry number to see its balanced lines.</p>
            )}
          </Card>
        </div>
      )}
      {tab === "trial" && (
        <Card title="Trial balance" subtitle="By account and currency">
          <form method="get" className="mb-3 flex items-end gap-2"><input type="hidden" name="tab" value="trial" /><label className="flex flex-col gap-1"><span className="label">As of</span><input type="date" name="asOf" defaultValue={sp1(sp.asOf)} className="input" /></label><button className="btn-secondary">Apply</button></form>
          <table className="data-table">
            <thead><tr><th>Currency</th><th>Account</th><th className="text-right">Debits</th><th className="text-right">Credits</th><th className="text-right">Net</th></tr></thead>
            <tbody>
              {tb.map((r) => (
                <tr key={r.currency + r.account_code}><td>{r.currency}</td><td>{r.account_code} · {r.name}</td><td className="num">{formatMoney(r.debit, r.currency)}</td><td className="num">{formatMoney(r.credit, r.currency)}</td><td className="num">{formatMoney((Number(r.debit) - Number(r.credit)).toFixed(2), r.currency)}</td></tr>
              ))}
              {[...new Set(tb.map((r) => r.currency))].map((c) => {
                const rs = tb.filter((r) => r.currency === c);
                const dr = sum(rs.map((r) => r.debit));
                const cr = sum(rs.map((r) => r.credit));
                return <tr key={c} className="font-semibold"><td>{c}</td><td>Totals {dr.eq(cr) ? <StatusBadge status="matched" label="Balanced" /> : <StatusBadge status="exception" label="Out of balance" />}</td><td className="num">{formatMoney(dr.toFixed(2), c)}</td><td className="num">{formatMoney(cr.toFixed(2), c)}</td><td /></tr>;
              })}
            </tbody>
          </table>
        </Card>
      )}
      {integrity && (
        <div className="grid gap-4 md:grid-cols-2">
          <Notice tone={integrity.unbalanced.length ? "error" : "success"} title="Journal balance check">{integrity.unbalanced.length ? `${integrity.unbalanced.length} unbalanced entries found.` : "Every posted journal entry balances in its currency."}</Notice>
          <Notice tone={integrity.audit.ok ? "success" : "error"} title="Audit chain verification">{integrity.audit.ok ? `Hash chain intact across ${integrity.audit.checked} audit records.` : `Chain broken at record ${integrity.audit.brokenAt}.`}</Notice>
        </div>
      )}
    </>
  );
}
