import Link from "next/link";
import { sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { listInvestors } from "@/server/investors";
import { listAgreements } from "@/server/agreements";
import { listPayments } from "@/server/payments";
import { Card, EmptyState, Money, PageHeader, StatusBadge, DateText } from "@/components/ui";
import { rows } from "@/server/ids";

export const metadata = { title: "Search" };

export default async function SearchPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const actor = await requireActor("admin");
  const q = ((await searchParams).q ?? "").trim();
  const db = await getDb();
  if (!q) return <><PageHeader title="Search" /><EmptyState title="Type in the search bar to find investors, agreements, payments and UTRs" /></>;
  const [inv, ags, pays] = await Promise.all([listInvestors(db, actor, { q, pageSize: 20 }), listAgreements(db, actor, { q, pageSize: 20 }), listPayments(db, actor, { limit: 500 })]);
  const p = pays.filter((x) => [x.p.code, x.p.utr ?? "", x.agreementCode, x.investorName].some((v) => v.toLowerCase().includes(q.toLowerCase()))).slice(0, 20);
  const entries = rows<{ id: string; entry_no: number; description: string; agreement_id: string | null; effective_date: string }>(
    await db.execute(sql`select id, entry_no, description, agreement_id, effective_date::text from journal_entries where reference ilike ${"%" + q + "%"} or description ilike ${"%" + q + "%"} order by entry_no desc limit 20`),
  );
  const none = !inv.rows.length && !ags.rows.length && !p.length && !entries.length;
  return (
    <>
      <PageHeader title={`Results for “${q}”`} subtitle="Only records within your authorised scope are shown." />
      {none && <EmptyState title="No matches" />}
      <div className="grid gap-6 lg:grid-cols-2">
        {inv.rows.length > 0 && (
          <Card title="Investors">
            <ul className="space-y-2 text-sm">{inv.rows.map((i) => <li key={i.id}><Link className="text-cyan" href={`/admin/investors/${i.id}`}>{i.legalName}</Link> <span className="text-muted">· {i.code} · {i.email}</span> <StatusBadge status={i.status} /></li>)}</ul>
          </Card>
        )}
        {ags.rows.length > 0 && (
          <Card title="Agreements">
            <ul className="space-y-2 text-sm">{ags.rows.map((a) => <li key={a.id}><Link className="text-cyan" href={`/admin/agreements/${a.id}`}>{a.code}</Link> <span className="text-muted">· {a.investorName} · <Money value={a.outstanding} currency={a.currency} /></span> <StatusBadge status={a.status} /></li>)}</ul>
          </Card>
        )}
        {p.length > 0 && (
          <Card title="Payments">
            <ul className="space-y-2 text-sm">{p.map((x) => <li key={x.p.id}><Link className="text-cyan" href={`/admin/agreements/${x.p.agreementId}?tab=transactions`}>{x.p.code}</Link> <span className="text-muted">· UTR {x.p.utr} · <DateText value={x.p.paymentDate} /> · <Money value={x.p.cashAmount} currency={x.p.currency} /></span> <StatusBadge status={x.p.status} /></li>)}</ul>
          </Card>
        )}
        {entries.length > 0 && (
          <Card title="Journal entries">
            <ul className="space-y-2 text-sm">{entries.map((e) => <li key={e.id}><Link className="text-cyan" href={`/admin/ledger?entry=${e.id}`}>#{e.entry_no}</Link> <span className="text-muted">· <DateText value={e.effective_date} /> · {e.description}</span></li>)}</ul>
          </Card>
        )}
      </div>
    </>
  );
}
