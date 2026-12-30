import Link from "next/link";
import { notFound } from "next/navigation";
import { Plus } from "lucide-react";
import { getDb } from "@/db/client";
import { listInvestors, getInvestor, activeCoordinatorOptions, listEntities } from "@/server/investors";
import { listAgreements } from "@/server/agreements";
import { listDocuments, DOC_CATEGORIES } from "@/server/documents";
import { listThreads, listTickets } from "@/server/communication";
import { isAppError } from "@/server/errors";
import type { Actor } from "@/server/rbac";
import { Card, DataTable, DL, DateText, EmptyState, FilterBar, Money, PageHeader, Rate, SelectFilter, StatusBadge, Tabs, humanize, sp1, Notice } from "@/components/ui";
import { ActionForm, Field, SelectField, TextArea, InlineAction } from "@/components/forms";
import { UploadDocument } from "@/components/upload";
import { addNoteAction, assignCoordinatorAction, bankChangeAction, endAssignmentAction, inviteUserAction, membershipAction, revealFieldAction, setInvestorStatusAction, updateInvestorAction } from "@/app/actions/ops";
import { formatDateTime, today } from "@/domain/dates";
import { maskTail } from "@/domain/money";

type SP = Record<string, string | string[] | undefined>;

export async function InvestorsList({ actor, sp, base }: { actor: Actor; sp: SP; base: string }) {
  const db = await getDb();
  const coordinators = actor.role === "admin" ? await activeCoordinatorOptions(db) : [];
  const entities = await listEntities(db);
  const page = Number(sp1(sp.page) ?? 1);
  const res = await listInvestors(db, actor, {
    q: sp1(sp.q),
    status: sp1(sp.status),
    kind: sp1(sp.kind),
    coordinatorId: sp1(sp.coordinatorId),
    entityId: sp1(sp.entityId),
    page,
    sort: (sp1(sp.sort) as "name") ?? "name",
    dir: sp.dir === "desc" ? "desc" : "asc",
  });
  const isCoord = actor.role === "coordinator";
  return (
    <>
      <PageHeader
        title={isCoord ? "Assigned investors" : "Investors"}
        subtitle={`${res.total} investor${res.total === 1 ? "" : "s"} in your scope`}
        actions={
          <Link href={`${base}/investors/new`} className="btn-primary">
            <Plus size={16} /> {isCoord ? "Draft investor" : "New investor"}
          </Link>
        }
      />
      <FilterBar action={`${base}/investors`} q={sp1(sp.q)} placeholder="Search name, ID, email…">
        <SelectFilter name="status" label="Status" value={sp1(sp.status)} options={["active", "pending_approval", "draft", "on_hold", "inactive", "closed"].map((s) => ({ value: s, label: humanize(s) }))} />
        <SelectFilter name="kind" label="Type" value={sp1(sp.kind)} options={[{ value: "individual", label: "Individual" }, { value: "corporate", label: "Corporate" }]} />
        <SelectFilter name="entityId" label="Entity" value={sp1(sp.entityId)} options={entities.map((e) => ({ value: e.id, label: e.code }))} />
        {!isCoord && <SelectFilter name="coordinatorId" label="Coordinator" value={sp1(sp.coordinatorId)} options={coordinators.map((c) => ({ value: c.id, label: c.name }))} />}
      </FilterBar>
      {isCoord && res.total === 0 && !sp1(sp.q) ? (
        <EmptyState title="No investors are assigned to you yet" body="An administrator assigns investors to coordinators. Once assigned, their portfolio, agreements and queries appear here." />
      ) : (
        <DataTable
          caption="Investors"
          basePath={`${base}/investors`}
          sp={sp}
          rows={res.rows}
          total={res.total}
          page={page}
          pageSize={res.pageSize}
          rowKey={(r) => r.id}
          rowHref={(r) => `${base}/investors/${r.id}`}
          columns={[
            { key: "code", label: "ID", sortable: true },
            { key: "legalName", label: "Investor", sortable: true, render: (r) => <span><span className="font-medium text-fg">{r.legalName}</span>{r.organisation && <span className="block text-xs text-muted">{r.organisation}</span>}</span> },
            { key: "kind", label: "Type", render: (r) => humanize(r.kind) },
            { key: "status", label: "Status", sortable: true, render: (r) => <StatusBadge status={r.status} /> },
            { key: "primaryCoordinator", label: "Primary coordinator", render: (r) => r.primaryCoordinator ?? <span className="text-subtle">Unassigned</span> },
            { key: "agreements", label: "Agreements", numeric: true },
            { key: "outstanding", label: "Principal o/s", numeric: true, render: (r) => <Money value={r.outstanding} currency={r.defaultCurrency} /> },
          ]}
        />
      )}
    </>
  );
}

export async function NewInvestor({ actor, base }: { actor: Actor; base: string }) {
  const db = await getDb();
  const entities = await listEntities(db);
  const coordinators = actor.role === "admin" ? await activeCoordinatorOptions(db) : [];
  const isCoord = actor.role === "coordinator";
  const { createInvestorAction } = await import("@/app/actions/ops");
  return (
    <>
      <PageHeader title={isCoord ? "Draft a new investor" : "New investor"} subtitle={isCoord ? "Drafts are reviewed by an administrator before the investor becomes active." : "Bank and identification numbers are encrypted at rest and masked in the interface."} crumbs={[{ href: `${base}/investors`, label: "Investors" }]} />
      <Card>
        <ActionForm action={createInvestorAction} submitLabel={isCoord ? "Submit draft" : "Create investor"} review reviewNote="Check the legal name, contact and bank details carefully.">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <SelectField label="Investor type" name="kind" required defaultValue="individual" options={[{ value: "individual", label: "Individual" }, { value: "corporate", label: "Corporate" }]} />
            <Field label="Legal name" name="legalName" required maxLength={200} />
            <Field label="Organisation (corporate)" name="organisation" maxLength={200} />
            <Field label="Email" name="email" type="email" required />
            <Field label="Phone" name="phone" type="tel" />
            <Field label="Onboarding date" name="onboardingDate" type="date" defaultValue={today()} />
            <Field label="Address line 1" name="line1" />
            <Field label="Address line 2" name="line2" />
            <Field label="City" name="city" />
            <Field label="State" name="state" />
            <Field label="Postcode" name="postcode" />
            <Field label="Country" name="country" defaultValue="India" />
            <SelectField label="ID type" name="idType" options={[{ value: "PAN", label: "PAN" }, { value: "Aadhaar", label: "Aadhaar" }, { value: "Passport", label: "Passport" }, { value: "CIN", label: "CIN (company)" }, { value: "LLPIN", label: "LLPIN" }]} />
            <Field label="ID number" name="idNumber" maxLength={40} hint="Stored encrypted" />
            <SelectField label="Default currency" name="defaultCurrency" required defaultValue="INR" options={["INR", "USD", "EUR", "GBP", "AED", "SGD"].map((c) => ({ value: c, label: c }))} />
            <Field label="Bank name" name="bankName" />
            <Field label="IFSC" name="bankIfsc" pattern="^[A-Za-z]{4}0[A-Za-z0-9]{6}$" />
            <Field label="Account number" name="bankAccount" inputMode="numeric" pattern="^\d{6,20}$" hint="Stored encrypted; shown masked" />
          </div>
          <fieldset>
            <legend className="label mb-2">Permitted borrowing entities</legend>
            <div className="flex flex-wrap gap-4">
              {entities.map((e) => (
                <label key={e.id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" name="entityIds" value={e.id} defaultChecked className="accent-[var(--color-cyan)]" /> {e.code} — {e.name}
                </label>
              ))}
            </div>
          </fieldset>
          {!isCoord && <SelectField label="Primary coordinator" name="primaryCoordinatorId" options={coordinators.map((c) => ({ value: c.id, label: c.name }))} />}
          <TextArea label="Authorised representatives" name="representatives" rows={2} hint="One per line: name, designation, email, phone, signatory (yes/no)" />
          <TextArea label="Internal note (never shown to the investor)" name="note" rows={2} />
        </ActionForm>
      </Card>
    </>
  );
}

export async function InvestorDetail({ actor, id, sp, base }: { actor: Actor; id: string; sp: SP; base: string }) {
  const db = await getDb();
  let inv: Awaited<ReturnType<typeof getInvestor>>;
  try {
    inv = await getInvestor(db, actor, id);
  } catch (e) {
    if (isAppError(e) && e.code === "not_found") notFound();
    throw e;
  }
  const tab = sp1(sp.tab) ?? "overview";
  const [ags, docs, threads, tickets, coordinators, entities] = await Promise.all([
    listAgreements(db, actor, { investorId: id, pageSize: 100 }),
    listDocuments(db, actor, { investorId: id }),
    listThreads(db, actor, id),
    listTickets(db, actor, { investorId: id }),
    actor.role === "admin" ? activeCoordinatorOptions(db) : Promise.resolve([]),
    listEntities(db),
  ]);
  const isAdmin = actor.role === "admin";
  const activeAssign = inv.assignments.filter((a) => a.active);
  return (
    <>
      <PageHeader
        title={inv.legalName}
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            {inv.code} · {humanize(inv.kind)} <StatusBadge status={inv.status} />
          </span>
        }
        crumbs={[{ href: `${base}/investors`, label: "Investors" }]}
        actions={
          <>
            <Link href={`${base}/agreements/new?investorId=${id}`} className="btn-primary">
              <Plus size={16} /> {isAdmin ? "New agreement" : "Draft agreement"}
            </Link>
            <Link href={`${base}/statements?investorId=${id}`} className="btn-secondary">
              Statement
            </Link>
          </>
        }
      />
      {inv.status === "pending_approval" && <div className="mb-4"><Notice tone="warn" title="Awaiting onboarding approval">This investor becomes active once an administrator approves the onboarding request.</Notice></div>}
      <Tabs
        base={`${base}/investors/${id}`}
        active={tab}
        tabs={[
          { key: "overview", label: "Overview" },
          { key: "agreements", label: "Agreements", count: ags.total },
          { key: "relationship", label: "Coordinators & notes" },
          { key: "documents", label: "Documents", count: docs.length },
          { key: "communication", label: "Communication", count: threads.length + tickets.length },
          ...(isAdmin ? [{ key: "access", label: "Access & users" }] : []),
        ]}
      />
      {tab === "overview" && (
        <div className="grid gap-6 lg:grid-cols-3">
          <Card title="Profile" className="lg:col-span-2">
            <DL
              cols={3}
              items={[
                ["Email", inv.email],
                ["Phone", inv.phone],
                ["Onboarded", <DateText key="d" value={inv.onboardingDate} />],
                ["Organisation", inv.organisation],
                ["ID", inv.idType ? `${inv.idType} ${maskTail(inv.idNumberLast4)}` : "—"],
                ["Default currency", inv.defaultCurrency],
                ["Address", [inv.address?.line1, inv.address?.line2, inv.address?.city, inv.address?.state, inv.address?.postcode, inv.address?.country].filter(Boolean).join(", ") || "—"],
                ["Bank", inv.bankName ? `${inv.bankName} · ${inv.bankIfsc ?? ""} · ${maskTail(inv.bankAccountLast4)}` : "—"],
                ["Permitted entities", inv.entities.map((e) => e.code).join(", ") || "—"],
              ]}
            />
            {inv.representatives.length > 0 && (
              <div className="mt-5">
                <p className="label mb-2">Authorised representatives</p>
                <ul className="space-y-1 text-sm">
                  {inv.representatives.map((r) => (
                    <li key={r.id}>
                      {r.name} {r.designation && <span className="text-muted">· {r.designation}</span>} {r.email && <span className="text-muted">· {r.email}</span>} {r.isAuthorisedSignatory && <StatusBadge status="signed" label="Signatory" />}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Card>
          <div className="space-y-6">
            <Card title="Coordinators">
              {activeAssign.length ? (
                <ul className="space-y-2 text-sm">
                  {activeAssign.map((a) => (
                    <li key={a.id} className="flex items-center justify-between">
                      <span>{a.name}</span>
                      <StatusBadge status={a.role === "temporary" ? "pending" : "active"} label={humanize(a.role)} />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted">No active coordinator.</p>
              )}
            </Card>
            {isAdmin && (
              <Card title="Status">
                <ActionForm action={setInvestorStatusAction} submitLabel="Change status" guardUnsaved={false}>
                  <input type="hidden" name="investorId" value={id} />
                  <SelectField label="New status" name="status" required defaultValue={inv.status} options={["active", "on_hold", "inactive", "closed"].map((s) => ({ value: s, label: humanize(s) }))} />
                  <Field label="Reason" name="reason" required />
                </ActionForm>
              </Card>
            )}
          </div>
          {isAdmin && (
            <Card title="Edit profile" className="lg:col-span-2">
              <ActionForm action={updateInvestorAction} submitLabel="Save changes" review>
                <input type="hidden" name="investorId" value={id} />
                <input type="hidden" name="version" value={inv.version} />
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <Field label="Legal name" name="legalName" required defaultValue={inv.legalName} />
                  <Field label="Organisation" name="organisation" defaultValue={inv.organisation} />
                  <Field label="Email" name="email" type="email" required defaultValue={inv.email} />
                  <Field label="Phone" name="phone" defaultValue={inv.phone} />
                  <Field label="Address line 1" name="line1" defaultValue={inv.address?.line1} />
                  <Field label="City" name="city" defaultValue={inv.address?.city} />
                  <Field label="State" name="state" defaultValue={inv.address?.state} />
                  <Field label="Postcode" name="postcode" defaultValue={inv.address?.postcode} />
                  <Field label="Country" name="country" defaultValue={inv.address?.country} />
                  <Field label="ID type" name="idType" defaultValue={inv.idType} />
                  <Field label="Replace ID number" name="idNumber" hint="Leave blank to keep the current value" />
                  <SelectField label="Default currency" name="defaultCurrency" required defaultValue={inv.defaultCurrency} options={["INR", "USD", "EUR", "GBP", "AED", "SGD"].map((c) => ({ value: c, label: c }))} />
                </div>
                <fieldset>
                  <legend className="label mb-2">Permitted entities</legend>
                  <div className="flex flex-wrap gap-4">
                    {entities.map((e) => (
                      <label key={e.id} className="flex items-center gap-2 text-sm">
                        <input type="checkbox" name="entityIds" value={e.id} defaultChecked={inv.entities.some((x) => x.id === e.id)} className="accent-[var(--color-cyan)]" /> {e.code}
                      </label>
                    ))}
                  </div>
                </fieldset>
              </ActionForm>
            </Card>
          )}
          {(isAdmin || actor.role === "coordinator") && (
            <Card title="Bank details change" subtitle="Requires maker-checker approval">
              <ActionForm action={bankChangeAction} submitLabel="Request change" review>
                <input type="hidden" name="investorId" value={id} />
                <Field label="Bank name" name="bankName" required />
                <Field label="IFSC" name="bankIfsc" required pattern="^[A-Za-z]{4}0[A-Za-z0-9]{6}$" />
                <Field label="Account number" name="bankAccount" required pattern="^\d{6,20}$" />
                <Field label="Reason & evidence reference" name="reason" required />
              </ActionForm>
              {isAdmin && (
                <div className="mt-4 border-t border-line-soft pt-4">
                  <ActionForm action={revealFieldAction} submitLabel="Reveal (audited)" guardUnsaved={false} submitClassName="btn-secondary">
                    <input type="hidden" name="investorId" value={id} />
                    <SelectField label="Field" name="field" required defaultValue="bankAccount" options={[{ value: "bankAccount", label: "Bank account number" }, { value: "idNumber", label: "ID number" }]} />
                    <Field label="Reason" name="reason" required />
                  </ActionForm>
                </div>
              )}
            </Card>
          )}
        </div>
      )}
      {tab === "agreements" && (
        <DataTable
          caption="Agreements"
          basePath={`${base}/investors/${id}`}
          rows={ags.rows}
          rowKey={(r) => r.id}
          rowHref={(r) => `${base}/agreements/${r.id}`}
          empty={<EmptyState title="No agreements yet" action={<Link href={`${base}/agreements/new?investorId=${id}`} className="btn-primary">Create agreement</Link>} />}
          columns={[
            { key: "code", label: "Agreement" },
            { key: "entityCode", label: "Entity" },
            { key: "status", label: "Status", render: (r) => <StatusBadge status={r.status} /> },
            { key: "rate", label: "Rate", numeric: true, render: (r) => <Rate value={r.rate} period={"ratePeriod" in r ? (r.ratePeriod as string | null) : null} /> },
            { key: "maturityDate", label: "Maturity", render: (r) => <DateText value={r.maturityDate} /> },
            { key: "facilityAmount", label: "Facility", numeric: true, render: (r) => <Money value={r.facilityAmount} currency={r.currency} /> },
            { key: "outstanding", label: "Principal o/s", numeric: true, render: (r) => <Money value={r.outstanding} currency={r.currency} /> },
          ]}
        />
      )}
      {tab === "relationship" && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Assignment history" subtitle="Effective-dated; access follows the active window">
            <ul className="space-y-3 text-sm">
              {inv.assignments.map((a) => (
                <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft pb-2">
                  <div>
                    <p className="font-medium text-fg">
                      {a.name} <span className="text-muted">· {humanize(a.role)}</span>
                    </p>
                    <p className="text-xs text-muted">
                      <DateText value={a.effectiveFrom} /> → {a.effectiveTo ? <DateText value={a.effectiveTo} /> : "open"} {a.reason && `· ${a.reason}`}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <StatusBadge status={a.active ? "active" : "closed"} label={a.active ? "Active" : "Ended"} />
                    {isAdmin && a.active && (
                      <InlineAction action={endAssignmentAction} hidden={{ assignmentId: a.id }} confirm="End this assignment now? Access is revoked immediately." className="btn-ghost text-xs">
                        End
                      </InlineAction>
                    )}
                  </div>
                </li>
              ))}
              {!inv.assignments.length && <li className="text-muted">No assignments yet.</li>}
            </ul>
            {isAdmin && (
              <div className="mt-5 border-t border-line-soft pt-4">
                <p className="mb-3 text-sm font-semibold">Assign or reassign</p>
                <ActionForm action={assignCoordinatorAction} submitLabel="Save assignment" review>
                  <input type="hidden" name="investorId" value={id} />
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <SelectField label="Coordinator" name="coordinatorId" required options={coordinators.map((c) => ({ value: c.id, label: c.name }))} />
                    <SelectField label="Role" name="role" required defaultValue="primary" options={[{ value: "primary", label: "Primary" }, { value: "secondary", label: "Secondary" }, { value: "temporary", label: "Temporary coverage" }]} />
                    <Field label="Effective from" name="effectiveFrom" type="date" required defaultValue={today()} />
                    <Field label="Until (required for temporary)" name="effectiveTo" type="date" />
                  </div>
                  <Field label="Reason" name="reason" required />
                </ActionForm>
              </div>
            )}
          </Card>
          <Card title="Internal notes, minutes & contact history" subtitle="Never visible to the investor; retained through reassignment">
            <ActionForm action={addNoteAction} submitLabel="Add note" resetOnSuccess guardUnsaved={false}>
              <input type="hidden" name="investorId" value={id} />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <SelectField label="Type" name="kind" required defaultValue="internal_note" options={[{ value: "internal_note", label: "Internal note" }, { value: "meeting_minutes", label: "Meeting minutes" }, { value: "contact_log", label: "Contact log" }]} />
                <Field label="Contact / meeting time" name="contactAt" type="datetime-local" />
              </div>
              <TextArea label="Note" name="body" required rows={3} maxLength={5000} />
            </ActionForm>
            <ul className="mt-5 space-y-3">
              {inv.notes.map((n) => (
                <li key={n.id} className="rounded-lg border border-line-soft bg-ink-2 p-3 text-sm">
                  <p className="text-xs text-muted">
                    {humanize(n.kind)} · {n.author} · {formatDateTime(n.createdAt)}
                    {n.contactAt && ` · contact ${formatDateTime(n.contactAt)}`}
                  </p>
                  <p className="mt-1 whitespace-pre-wrap text-fg-2">{n.body}</p>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      )}
      {tab === "documents" && (
        <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
          <DocumentTable docs={docs} showInvestor={false} />
          <UploadDocument investorId={id} categories={Object.entries(DOC_CATEGORIES).filter(([k]) => k !== "acceptance_evidence").map(([value, label]) => ({ value, label }))} allowInternal />
        </div>
      )}
      {tab === "communication" && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Conversations">
            {threads.length ? (
              <ul className="space-y-2 text-sm">
                {threads.map((t) => (
                  <li key={t.t.id}>
                    <Link href={`${base}/communication?thread=${t.t.id}`} className="text-cyan hover:underline">
                      {t.t.subject}
                    </Link>{" "}
                    <span className="text-xs text-muted">· {humanize(t.t.kind)} · {t.count} messages</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted">No conversations.</p>
            )}
          </Card>
          <Card title="Support tickets">
            {tickets.length ? (
              <ul className="space-y-2 text-sm">
                {tickets.map((t) => (
                  <li key={t.t.id} className="flex items-center justify-between gap-2">
                    <Link href={`${base === "/admin" ? "/admin/communication" : "/coordinator/queries"}?ticket=${t.t.id}`} className="text-cyan hover:underline">
                      {t.t.code} · {t.t.subject}
                    </Link>
                    <StatusBadge status={t.t.status} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted">No tickets.</p>
            )}
          </Card>
        </div>
      )}
      {tab === "access" && isAdmin && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Investor portal users" subtitle="Corporate investors may have several authorised users">
            <ul className="space-y-2 text-sm">
              {inv.members.map((m) => (
                <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft pb-2">
                  <span>
                    {m.name} <span className="text-muted">· {m.email} · {humanize(m.membershipRole)}</span>
                  </span>
                  <span className="flex items-center gap-2">
                    <StatusBadge status={m.membershipStatus === "active" ? m.status : "closed"} label={m.membershipStatus === "active" ? humanize(m.status) : "Revoked"} />
                    <InlineAction action={membershipAction} hidden={{ membershipId: m.id, status: m.membershipStatus === "active" ? "revoked" : "active" }} className="btn-ghost text-xs" confirm={m.membershipStatus === "active" ? "Revoke this user's access to the investor account immediately?" : undefined}>
                      {m.membershipStatus === "active" ? "Revoke" : "Restore"}
                    </InlineAction>
                  </span>
                </li>
              ))}
              {!inv.members.length && <li className="text-muted">No portal users yet.</li>}
            </ul>
          </Card>
          <Card title="Invite a portal user">
            <ActionForm action={inviteUserAction} submitLabel="Create invitation" resetOnSuccess guardUnsaved={false}>
              <input type="hidden" name="role" value="user" />
              <input type="hidden" name="investorId" value={id} />
              <Field label="Full name" name="name" required />
              <Field label="Email" name="email" type="email" required />
              <SelectField label="Membership" name="membershipRole" required defaultValue="owner" options={[{ value: "owner", label: "Owner" }, { value: "signatory", label: "Authorised signatory" }, { value: "viewer", label: "Viewer" }]} />
              <Field label="Phone (for optional WhatsApp/SMS)" name="phone" type="tel" />
            </ActionForm>
          </Card>
        </div>
      )}
    </>
  );
}

export function DocumentTable({ docs, showInvestor = true }: { docs: Awaited<ReturnType<typeof listDocuments>>; showInvestor?: boolean }) {
  if (!docs.length) return <EmptyState title="No documents" body="Uploaded agreements, KYC records, receipts and certificates appear here." />;
  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th>Title</th>
            {showInvestor && <th>Investor</th>}
            <th>Category</th>
            <th>Visibility</th>
            <th>Version</th>
            <th>Expires</th>
            <th>Updated</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {docs.map(({ d, investorName, agreementCode, filename, sizeBytes }) => (
            <tr key={d.id}>
              <td>
                <span className="font-medium text-fg">{d.title}</span>
                <span className="block text-xs text-muted">
                  {filename ?? (d.category === "acceptance_evidence" ? "Click-through acceptance record" : "")}
                  {sizeBytes ? ` · ${(sizeBytes / 1024).toFixed(0)} KB` : ""}
                  {agreementCode && ` · ${agreementCode}`}
                </span>
              </td>
              {showInvestor && <td>{investorName ?? "Organisation"}</td>}
              <td>{DOC_CATEGORIES[d.category] ?? d.category}</td>
              <td>
                <StatusBadge status={d.visibility} label={d.visibility === "internal" ? "Internal" : "Investor"} />
              </td>
              <td>v{d.currentVersionNo}</td>
              <td>{d.expiresOn ? <DateText value={d.expiresOn} /> : "—"}</td>
              <td className="whitespace-nowrap text-xs">{formatDateTime(d.updatedAt)}</td>
              <td>
                {d.currentVersionNo > 0 ? (
                  <a className="text-cyan hover:underline" href={`/api/v1/documents/${d.id}/download`}>
                    Download
                  </a>
                ) : d.acceptanceEvidence ? (
                  <span className="text-xs text-muted" title={JSON.stringify(d.acceptanceEvidence)}>
                    SHA-256 {String(d.signedChecksum).slice(0, 10)}…
                  </span>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

