import { and, desc, eq, ilike } from "drizzle-orm";
import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { auditLogs, users } from "@/db/schema";
import { requirePermission } from "@/server/rbac";
import { verifyAuditChain } from "@/server/audit";
import { DataTable, EmptyState, FilterBar, Notice, PageHeader, SelectFilter, sp1, humanize } from "@/components/ui";
import { formatDateTime } from "@/domain/dates";

export const metadata = { title: "Audit trail" };

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("admin");
  requirePermission(actor, "audit.view");
  const sp = await searchParams;
  const db = await getDb();
  const conds = [];
  if (sp1(sp.q)) conds.push(ilike(auditLogs.action, `%${sp1(sp.q)}%`));
  if (sp1(sp.targetType)) conds.push(eq(auditLogs.targetType, sp1(sp.targetType)!));
  if (sp1(sp.role)) conds.push(eq(auditLogs.actorRole, sp1(sp.role)!));
  if (sp1(sp.targetId)) conds.push(eq(auditLogs.targetId, sp1(sp.targetId)!));
  const [rows, chain, types] = await Promise.all([
    db.select({ a: auditLogs, name: users.name }).from(auditLogs).leftJoin(users, eq(users.id, auditLogs.actorId)).where(conds.length ? and(...conds) : undefined).orderBy(desc(auditLogs.id)).limit(300),
    sp1(sp.verify) ? verifyAuditChain(db) : Promise.resolve(null),
    db.selectDistinct({ t: auditLogs.targetType }).from(auditLogs),
  ]);
  return (
    <>
      <PageHeader title="Audit trail" subtitle="Append-only and hash-chained. Secrets and protected identifiers are redacted." actions={<a className="btn-secondary" href="/api/v1/audit/export">Export CSV</a>} />
      <div className="mb-4">
        {chain ? (
          <Notice tone={chain.ok ? "success" : "error"} title={chain.ok ? "Tamper check passed" : "Tamper check FAILED"}>{chain.ok ? `All ${chain.checked} records verify against the hash chain.` : `The hash chain is broken at record ${chain.brokenAt}. Investigate immediately.`}</Notice>
        ) : (
          <a href="/admin/audit?verify=1" className="btn-secondary">Verify hash chain now</a>
        )}
      </div>
      <FilterBar action="/admin/audit" q={sp1(sp.q)} placeholder="Filter by action, e.g. payment">
        <SelectFilter name="targetType" label="Target" value={sp1(sp.targetType)} options={types.map((t) => ({ value: t.t, label: humanize(t.t) }))} />
        <SelectFilter name="role" label="Actor role" value={sp1(sp.role)} options={["admin", "coordinator", "user", "system"].map((r) => ({ value: r, label: humanize(r) }))} />
      </FilterBar>
      <DataTable
        caption="Audit records"
        basePath="/admin/audit"
        sp={sp}
        rows={rows}
        rowKey={(r) => String(r.a.id)}
        empty={<EmptyState title="No audit records match" />}
        columns={[
          { key: "id", label: "#", render: (r) => r.a.id },
          { key: "at", label: "Time", render: (r) => <span className="whitespace-nowrap">{formatDateTime(r.a.createdAt)}</span> },
          { key: "actor", label: "Actor", render: (r) => <span>{r.name ?? "System"}<span className="block text-xs text-muted">{r.a.actorRole}{r.a.ip && ` · ${r.a.ip}`}</span></span> },
          { key: "action", label: "Action", render: (r) => <code className="text-xs">{r.a.action}</code> },
          { key: "target", label: "Target", render: (r) => <span className="text-xs">{humanize(r.a.targetType)} {r.a.targetId?.slice(0, 8)}</span> },
          { key: "reason", label: "Reason", render: (r) => r.a.reason ?? "" },
          { key: "changes", label: "Changes", render: (r) => (r.a.changes ? <details><summary className="cursor-pointer text-xs text-cyan">View</summary><pre className="mt-1 max-w-md overflow-auto whitespace-pre-wrap text-[11px] text-muted">{JSON.stringify(r.a.changes, null, 1).slice(0, 2000)}</pre></details> : "") },
          { key: "hash", label: "Hash", render: (r) => <code className="text-[10px] text-subtle" title={r.a.hash}>{r.a.hash.slice(0, 10)}</code> },
        ]}
      />
    </>
  );
}
