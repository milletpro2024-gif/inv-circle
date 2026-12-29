import { asc, desc, eq, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { approvalPolicies, benchmarkRates, businessEntities, holidays, outboxEvents, permissionOverrides, settings, users, notifications } from "@/db/schema";
import { recentJobRuns } from "@/server/jobs";
import { ACTION_LABELS, type ApprovalAction } from "@/server/approvals";
import { PERMISSIONS, roleDefaults, type Role, requirePermission } from "@/server/rbac";
import { Card, DataTable, DateText, Money, PageHeader, StatusBadge, Tabs, humanize, sp1, Notice } from "@/components/ui";
import { ActionForm, Checkbox, Field, InlineAction, SelectField } from "@/components/forms";
import { benchmarkAction, entityAction, holidayAction, inviteUserAction, permissionOverrideAction, policyAction, resetMfaAction, runJobAction, setUserStatusAction, treasuryAction } from "@/app/actions/ops";
import { formatDateTime, today } from "@/domain/dates";
import { rows as rowsOf } from "@/server/ids";

export const metadata = { title: "Settings" };

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("admin");
  requirePermission(actor, "settings.manage");
  const sp = await searchParams;
  const tab = sp1(sp.tab) ?? "users";
  const db = await getDb();
  return (
    <>
      <PageHeader title="Settings" subtitle="Changes here are permission-controlled and audited." />
      <Tabs
        base="/admin/settings"
        active={tab}
        tabs={[
          { key: "users", label: "Users & roles" },
          { key: "approvals", label: "Approval thresholds" },
          { key: "entities", label: "Entities" },
          { key: "rates", label: "Benchmarks & holidays" },
          { key: "treasury", label: "Treasury" },
          { key: "jobs", label: "Jobs & delivery" },
        ]}
      />
      {tab === "users" && <UsersTab db={db} sp={sp} />}
      {tab === "approvals" && <PoliciesTab db={db} />}
      {tab === "entities" && <EntitiesTab db={db} />}
      {tab === "rates" && <RatesTab db={db} />}
      {tab === "treasury" && <TreasuryTab db={db} />}
      {tab === "jobs" && <JobsTab db={db} />}
    </>
  );
}

type DBT = Awaited<ReturnType<typeof getDb>>;

async function UsersTab({ db, sp }: { db: DBT; sp: Record<string, string | undefined> }) {
  const role = sp1(sp.role) ?? "admin";
  const list = await db.select().from(users).where(eq(users.role, role)).orderBy(asc(users.name));
  const overrides = await db.select().from(permissionOverrides);
  return (
    <div className="grid gap-6 xl:grid-cols-[2fr_1fr]">
      <div>
        <Tabs base={`/admin/settings?tab=users`} active={role} tabs={[{ key: "admin", label: "Admins" }, { key: "coordinator", label: "Coordinators" }, { key: "user", label: "Investor users" }]} />
        <DataTable
          caption="Users"
          basePath="/admin/settings"
          rows={list}
          rowKey={(u) => u.id}
          columns={[
            { key: "name", label: "User", render: (u) => <span><span className="font-medium text-fg">{u.name}</span><span className="block text-xs text-muted">{u.email}</span></span> },
            { key: "status", label: "Status", render: (u) => <StatusBadge status={u.lockedUntil && u.lockedUntil > new Date() ? "locked" : u.status} /> },
            { key: "mfa", label: "MFA", render: (u) => (u.mfaEnabled ? <StatusBadge status="active" label="Enabled" /> : u.mfaRequired || u.role === "admin" ? <StatusBadge status="pending" label="Required" /> : <StatusBadge status="inactive" label="Off" />) },
            { key: "scope", label: "Scope", render: (u) => (u.role === "admin" ? (u.allEntities ? "All entities" : "Restricted") : "—") },
            { key: "last", label: "Last sign-in", render: (u) => formatDateTime(u.lastLoginAt) },
            { key: "ovr", label: "Overrides", render: (u) => overrides.filter((o) => o.userId === u.id).map((o) => `${o.effect === "grant" ? "+" : "−"}${o.permission}`).join(", ") || "—" },
            {
              key: "act",
              label: "",
              render: (u) => (
                <div className="flex flex-wrap gap-1">
                  {u.status === "active" && <InlineAction action={setUserStatusAction} hidden={{ userId: u.id, status: "deactivated", reason: "Deactivated in settings" }} confirm={`Deactivate ${u.name}? Sessions end immediately.`} className="btn-ghost text-xs">Deactivate</InlineAction>}
                  {u.status === "deactivated" && <InlineAction action={setUserStatusAction} hidden={{ userId: u.id, status: "active", reason: "Reactivated" }} className="btn-ghost text-xs">Reactivate</InlineAction>}
                  {u.mfaEnabled && <InlineAction action={resetMfaAction} hidden={{ userId: u.id }} confirm="Reset MFA? The user must enrol again." className="btn-ghost text-xs">Reset MFA</InlineAction>}
                </div>
              ),
            },
          ]}
        />
        <Card title="Role permission matrix" className="mt-6" subtitle="Defaults; enforced server-side in every API, action, export and download">
          <div className="table-wrap">
            <table className="data-table text-xs">
              <thead><tr><th>Permission</th>{(["admin", "coordinator", "user"] as Role[]).map((r) => <th key={r}>{humanize(r)}</th>)}</tr></thead>
              <tbody>
                {PERMISSIONS.map((p) => (
                  <tr key={p}><td className="font-mono">{p}</td>{(["admin", "coordinator", "user"] as Role[]).map((r) => <td key={r}>{roleDefaults(r).includes(p) ? <StatusBadge status="active" label="Yes" /> : <span className="text-subtle">—</span>}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </div>
      <div className="space-y-6">
        <Card title="Invite an administrator">
          <ActionForm action={inviteUserAction} submitLabel="Create invitation" resetOnSuccess guardUnsaved={false}>
            <input type="hidden" name="role" value="admin" />
            <Field label="Full name" name="name" required />
            <Field label="Email" name="email" type="email" required />
            <Checkbox label="Access to all entities" name="allEntities" defaultChecked />
            <p className="text-xs text-subtle">MFA enrolment is mandatory at first sign-in.</p>
          </ActionForm>
        </Card>
        <Card title="Custom permission override" subtitle="Least privilege: grant or deny a single capability">
          <ActionForm action={permissionOverrideAction} submitLabel="Save override" guardUnsaved={false}>
            <SelectField label="User" name="userId" required options={list.map((u) => ({ value: u.id, label: u.name }))} />
            <SelectField label="Permission" name="permission" required options={PERMISSIONS.map((p) => ({ value: p, label: p }))} />
            <SelectField label="Effect" name="effect" required defaultValue="deny" options={[{ value: "grant", label: "Grant" }, { value: "deny", label: "Deny" }, { value: "remove", label: "Remove override" }]} />
            <Field label="Reason" name="reason" required />
          </ActionForm>
        </Card>
      </div>
    </div>
  );
}

async function PoliciesTab({ db }: { db: DBT }) {
  const [list, entities] = await Promise.all([db.select().from(approvalPolicies).orderBy(asc(approvalPolicies.action), asc(approvalPolicies.minAmount)), db.select().from(businessEntities)]);
  const actions = [...Object.keys(ACTION_LABELS), "backdated_entry"];
  return (
    <div className="grid gap-6 xl:grid-cols-[2fr_1fr]">
      <DataTable
        caption="Approval policies"
        basePath="/admin/settings"
        rows={list}
        rowKey={(p) => p.id}
        columns={[
          { key: "action", label: "Action", render: (p) => ACTION_LABELS[p.action as ApprovalAction] ?? humanize(p.action) },
          { key: "entity", label: "Entity", render: (p) => entities.find((e) => e.id === p.entityId)?.code ?? "All" },
          { key: "min", label: "From amount", numeric: true, render: (p) => <Money value={p.minAmount} /> },
          { key: "req", label: "Approvals required", numeric: true, render: (p) => p.requiredApprovals },
          { key: "active", label: "Status", render: (p) => <StatusBadge status={p.active ? "active" : "inactive"} /> },
          { key: "t", label: "", render: (p) => <InlineAction action={policyAction} hidden={{ op: "toggle", policyId: p.id }} className="btn-ghost text-xs">{p.active ? "Disable" : "Enable"}</InlineAction> },
        ]}
      />
      <Card title="Add threshold" subtitle="The highest applicable requirement wins. Makers can never approve their own requests.">
        <ActionForm action={policyAction} submitLabel="Add threshold" guardUnsaved={false}>
          <SelectField label="Action" name="action" required options={actions.map((a) => ({ value: a, label: ACTION_LABELS[a as ApprovalAction] ?? humanize(a) }))} />
          <SelectField label="Entity" name="entityId" options={entities.map((e) => ({ value: e.id, label: e.code }))} />
          <Field label="From amount" name="minAmount" defaultValue="0" inputMode="decimal" />
          <Field label="Approvals required" name="requiredApprovals" type="number" min={1} max={5} defaultValue="2" required />
        </ActionForm>
      </Card>
    </div>
  );
}

async function EntitiesTab({ db }: { db: DBT }) {
  const list = await db.select().from(businessEntities).orderBy(asc(businessEntities.code));
  return (
    <div className="grid gap-6 xl:grid-cols-[2fr_1fr]">
      <DataTable caption="Entities" basePath="/admin/settings" rows={list} rowKey={(e) => e.id} columns={[{ key: "code", label: "Code" }, { key: "name", label: "Name" }, { key: "kind", label: "Type", render: (e) => humanize(e.kind) }, { key: "baseCurrency", label: "Currency" }, { key: "registrationNo", label: "Registration" }, { key: "status", label: "Status", render: (e) => <StatusBadge status={e.status} /> }]} />
      <Card title="Add borrowing entity / division">
        <ActionForm action={entityAction} submitLabel="Add entity" resetOnSuccess guardUnsaved={false}>
          <Field label="Code" name="code" required maxLength={20} />
          <Field label="Legal name" name="name" required />
          <SelectField label="Type" name="kind" required defaultValue="company" options={[{ value: "company", label: "Company" }, { value: "division", label: "Division" }]} />
          <SelectField label="Base currency" name="baseCurrency" required defaultValue="INR" options={["INR", "USD", "EUR", "GBP", "AED", "SGD"].map((c) => ({ value: c, label: c }))} />
          <Field label="Registration no." name="registrationNo" />
        </ActionForm>
      </Card>
    </div>
  );
}

async function RatesTab({ db }: { db: DBT }) {
  const [bm, hol] = await Promise.all([db.select().from(benchmarkRates).orderBy(desc(benchmarkRates.effectiveFrom)).limit(100), db.select().from(holidays).orderBy(asc(holidays.date))]);
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card title="Benchmark rate history" subtitle="Source history for floating-rate resets">
        <ActionForm action={benchmarkAction} submitLabel="Record rate" resetOnSuccess guardUnsaved={false}>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Benchmark" name="benchmark" required placeholder="REPO" />
            <Field label="Rate (%)" name="ratePct" required inputMode="decimal" />
            <Field label="Effective from" name="effectiveFrom" type="date" required defaultValue={today()} />
            <Field label="Source" name="source" placeholder="RBI press release" />
          </div>
        </ActionForm>
        <table className="data-table mt-4 text-xs"><thead><tr><th>Benchmark</th><th>Effective</th><th className="text-right">Rate</th><th>Source</th></tr></thead><tbody>{bm.map((b) => <tr key={b.id}><td>{b.benchmark}</td><td><DateText value={b.effectiveFrom} /></td><td className="num">{(Number(b.rate) * 100).toFixed(4)}%</td><td>{b.source}</td></tr>)}</tbody></table>
      </Card>
      <Card title="Holiday calendar" subtitle="Used by business-day adjustment of due dates">
        <ActionForm action={holidayAction} submitLabel="Add holiday" resetOnSuccess guardUnsaved={false}>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Date" name="date" type="date" required />
            <Field label="Name" name="name" required />
          </div>
        </ActionForm>
        <ul className="mt-4 max-h-80 space-y-1 overflow-y-auto text-sm">{hol.map((h) => <li key={h.id} className="flex justify-between"><DateText value={h.date} /><span className="text-muted">{h.name}</span></li>)}</ul>
      </Card>
    </div>
  );
}

async function TreasuryTab({ db }: { db: DBT }) {
  const [s] = await db.select().from(settings).where(eq(settings.key, "treasury.cash"));
  const v = s?.value as { amount: string; currency: string; asOf: string; source: string } | undefined;
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card title="Reliable cash position" subtitle="Enables cash-flow coverage on the command centre">
        {v && <p className="mb-4 text-sm">Current: <Money value={v.amount} currency={v.currency} className="font-semibold" /> as of <DateText value={v.asOf} /> ({v.source}).</p>}
        <ActionForm action={treasuryAction} submitLabel="Record cash position" review guardUnsaved={false}>
          <Field label="Cash available" name="amount" required inputMode="decimal" />
          <SelectField label="Currency" name="currency" required defaultValue="INR" options={["INR", "USD", "EUR", "GBP", "AED", "SGD"].map((c) => ({ value: c, label: c }))} />
          <Field label="As of" name="asOf" type="date" required defaultValue={today()} />
          <Field label="Source" name="source" required placeholder="Bank balance confirmation" />
        </ActionForm>
      </Card>
      <Notice tone="info" title="Why manual?">Bank execution and live bank feeds are future modules. Coverage is shown only when a dated cash position from a reliable source is recorded, and contractual obligations are never mixed with scenario forecasts.</Notice>
    </div>
  );
}

async function JobsTab({ db }: { db: DBT }) {
  const runs = await recentJobRuns(db, 40);
  const outbox = rowsOf<{ status: string; n: number }>(await db.execute(sql`select status, count(*)::int as n from ${outboxEvents} group by status`));
  const delivery = rowsOf<{ channel: string; status: string; n: number }>(await db.execute(sql`select channel, status, count(*)::int as n from ${notifications} group by channel, status order by channel`));
  return (
    <div className="grid gap-6 xl:grid-cols-[2fr_1fr]">
      <DataTable
        caption="Job runs"
        basePath="/admin/settings"
        rows={runs}
        rowKey={(r) => r.id}
        columns={[
          { key: "job", label: "Job", render: (r) => r.job },
          { key: "key", label: "Run key", render: (r) => <code className="text-xs">{r.runKey}</code> },
          { key: "status", label: "Status", render: (r) => <StatusBadge status={r.status} /> },
          { key: "attempts", label: "Attempts", numeric: true, render: (r) => r.attempts },
          { key: "processed", label: "Processed", numeric: true, render: (r) => r.processed },
          { key: "by", label: "Trigger", render: (r) => <span className="text-xs">{r.triggeredBy.startsWith("manual") ? "Manual" : humanize(r.triggeredBy)}</span> },
          { key: "at", label: "Started", render: (r) => formatDateTime(r.startedAt) },
          { key: "err", label: "Detail", render: (r) => (r.error ? <details><summary className="cursor-pointer text-xs text-rose">Error</summary><pre className="max-w-sm whitespace-pre-wrap text-[11px]">{r.error.slice(0, 800)}</pre></details> : <span className="text-xs text-muted">{r.detail ? JSON.stringify(r.detail).slice(0, 80) : ""}</span>) },
        ]}
      />
      <div className="space-y-6">
        <Card title="Run a job" subtitle="Authorised, audited reruns. Postings are idempotent: reruns never double-post.">
          <ActionForm action={runJobAction} submitLabel="Run now" guardUnsaved={false}>
            <SelectField label="Job" name="job" required defaultValue="daily" options={[{ value: "daily", label: "Daily processing (accruals, dues, reminders)" }, { value: "dispatch", label: "Notification dispatch" }]} />
            <Field label="Business date" name="businessDate" type="date" defaultValue={today()} max={today()} />
            <Checkbox label="Force rerun of a succeeded date" name="force" />
            <Field label="Reason" name="reason" required defaultValue="Manual run" />
          </ActionForm>
        </Card>
        <Card title="Delivery health">
          <p className="label mb-1">Outbox</p>
          <p className="mb-3 flex flex-wrap gap-2">{outbox.map((o) => <StatusBadge key={o.status} status={o.status} label={`${humanize(o.status)}: ${o.n}`} />)}</p>
          <p className="label mb-1">Notifications</p>
          <ul className="space-y-1 text-sm">{delivery.map((d) => <li key={d.channel + d.status} className="flex justify-between"><span>{humanize(d.channel)}</span><StatusBadge status={d.status} label={`${humanize(d.status)}: ${d.n}`} /></li>)}</ul>
        </Card>
      </div>
    </div>
  );
}
