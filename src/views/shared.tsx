import Link from "next/link";
import { getDb } from "@/db/client";
import { listDocuments, DOC_CATEGORIES } from "@/server/documents";
import { getThread, getTicket, listThreads, listTickets, THREAD_KINDS, TICKET_CATEGORIES, PRIORITIES } from "@/server/communication";
import { listInvestors, activeCoordinatorOptions } from "@/server/investors";
import { availableReports, runReport, runScenario, type ReportParams } from "@/server/reports";
import { buildStatement, defaultPeriod, agreementsForInvestor, statementRows, STATEMENT_COLUMNS } from "@/server/statements";
import { listInApp, EVENT_LABELS, CHANNELS, type EventType } from "@/server/notifications";
import { listEntities } from "@/server/investors";
import { isAppError } from "@/server/errors";
import { can, type Actor } from "@/server/rbac";
import { Card, DataTable, EmptyState, FilterBar, Money, Notice, PageHeader, SelectFilter, StatusBadge, humanize, sp1, Tabs } from "@/components/ui";
import { ActionForm, Field, InlineAction, SelectField, TextArea, Checkbox } from "@/components/forms";
import { UploadDocument } from "@/components/upload";
import { MoneyChart } from "@/components/charts";
import { DocumentTable } from "./investors";
import { closeThreadAction, createThreadAction, createTicketAction, markReadAction, notificationPrefAction, postMessageAction, replyTicketAction, updateTicketAction } from "@/app/actions/ops";
import { formatDate, formatDateTime, monthEnd } from "@/domain/dates";
import { SUPPORTED_CURRENCIES, formatMoney } from "@/domain/money";
import { notificationPreferences } from "@/db/schema";
import { eq } from "drizzle-orm";

type SP = Record<string, string | string[] | undefined>;

export async function DocumentsView({ actor, sp, base }: { actor: Actor; sp: SP; base: string }) {
  const db = await getDb();
  const docs = await listDocuments(db, actor, { q: sp1(sp.q), category: sp1(sp.category), visibility: sp1(sp.visibility), investorId: sp1(sp.investorId) });
  const investors = actor.role === "user" ? null : await listInvestors(db, actor, { pageSize: 200 });
  const isUser = actor.role === "user";
  const myInvestor = isUser ? actor.memberships[0]?.investorId : undefined;
  return (
    <>
      <PageHeader title="Documents" subtitle="Private vault. Downloads use short-lived signed links and every access is logged." />
      <FilterBar action={`${base}/documents`} q={sp1(sp.q)} placeholder="Search titles…">
        <SelectFilter name="category" label="Category" value={sp1(sp.category)} options={Object.entries(DOC_CATEGORIES).map(([value, label]) => ({ value, label }))} />
        {!isUser && <SelectFilter name="visibility" label="Visibility" value={sp1(sp.visibility)} options={[{ value: "investor", label: "Investor-visible" }, { value: "internal", label: "Internal" }]} />}
        {investors && <SelectFilter name="investorId" label="Investor" value={sp1(sp.investorId)} options={investors.rows.map((i) => ({ value: i.id, label: i.legalName }))} />}
      </FilterBar>
      <div className="grid gap-6 xl:grid-cols-[2fr_1fr]">
        <DocumentTable docs={docs} showInvestor={!isUser} />
        {can(actor, "documents.upload") && (isUser ? myInvestor : true) && (
          <div className="space-y-3">
            {!isUser && investors && <InvestorUploadPicker investors={investors.rows} sp={sp} base={base} />}
            {(isUser || sp1(sp.investorId) || actor.role === "admin") && (
              <UploadDocument
                investorId={isUser ? myInvestor : sp1(sp.investorId) ?? null}
                allowInternal={!isUser}
                categories={Object.entries(DOC_CATEGORIES)
                  .filter(([k]) => (isUser ? ["identification", "corporate_record", "bank_proof", "withholding_certificate", "other"].includes(k) : k !== "acceptance_evidence"))
                  .map(([value, label]) => ({ value, label }))}
              />
            )}
          </div>
        )}
      </div>
    </>
  );
}

function InvestorUploadPicker({ investors, sp, base }: { investors: { id: string; legalName: string }[]; sp: SP; base: string }) {
  return (
    <form method="get" action={`${base}/documents`} className="card flex items-end gap-2 p-4">
      <label className="flex flex-1 flex-col gap-1">
        <span className="label">Upload for investor</span>
        <select name="investorId" defaultValue={sp1(sp.investorId) ?? ""} className="input">
          <option value="">Organisation (no investor)</option>
          {investors.map((i) => (
            <option key={i.id} value={i.id}>
              {i.legalName}
            </option>
          ))}
        </select>
      </label>
      <button className="btn-secondary">Select</button>
    </form>
  );
}

export async function CommunicationView({ actor, sp, base, mode = "all" }: { actor: Actor; sp: SP; base: string; mode?: "all" | "tickets" | "threads" }) {
  const db = await getDb();
  const threadId = sp1(sp.thread);
  const ticketId = sp1(sp.ticket);
  const tab = sp1(sp.tab) ?? (mode === "tickets" || ticketId ? "tickets" : "messages");
  const [threads, tickets, investors, coordinators] = await Promise.all([
    listThreads(db, actor),
    listTickets(db, actor, { status: sp1(sp.status) }),
    actor.role === "user" ? Promise.resolve(null) : listInvestors(db, actor, { pageSize: 200 }),
    actor.role === "admin" ? activeCoordinatorOptions(db) : Promise.resolve([]),
  ]);
  let thread: Awaited<ReturnType<typeof getThread>> | null = null;
  let ticket: Awaited<ReturnType<typeof getTicket>> | null = null;
  try {
    if (threadId) thread = await getThread(db, actor, threadId);
    if (ticketId) ticket = await getTicket(db, actor, ticketId);
  } catch (e) {
    if (!isAppError(e)) throw e;
  }
  const isUser = actor.role === "user";
  const investorOptions = isUser ? actor.memberships.map((m) => ({ value: m.investorId, label: "My account" })) : investors!.rows.map((i) => ({ value: i.id, label: i.legalName }));
  const title = mode === "tickets" ? (isUser ? "Support" : "Queries") : "Communication";
  return (
    <>
      <PageHeader title={title} subtitle={isUser ? "Message your coordinator, request meetings or documents, and track support tickets." : "Investor conversations and support tickets in your scope. Internal notes are never shown to investors."} />
      {mode === "all" && (
        <Tabs
          base={`${base}/communication`}
          active={tab}
          tabs={[
            { key: "messages", label: "Messages", count: threads.length },
            { key: "tickets", label: "Tickets", count: tickets.filter((t) => !["resolved", "closed"].includes(t.t.status)).length },
          ]}
        />
      )}
      {tab === "messages" && mode !== "tickets" && (
        <div className="grid gap-6 lg:grid-cols-[1fr_1.5fr]">
          <div className="space-y-4">
            <Card title="Conversations" padded={false}>
              {threads.length ? (
                <ul className="divide-y divide-line-soft">
                  {threads.map((t) => (
                    <li key={t.t.id}>
                      <Link href={`${base}/${mode === "all" ? "communication" : "coordinator"}?thread=${t.t.id}`} className={`block px-5 py-3 hover:bg-surface-2 ${t.t.id === threadId ? "bg-surface-2" : ""}`}>
                        <p className="flex items-center justify-between gap-2 text-sm font-semibold text-fg">
                          <span className="truncate">{t.t.subject}</span>
                          <StatusBadge status={t.t.status} />
                        </p>
                        <p className="mt-0.5 truncate text-xs text-muted">
                          {!isUser && `${t.investorName} · `}
                          {THREAD_KINDS[t.t.kind as keyof typeof THREAD_KINDS]} · {formatDateTime(t.t.lastMessageAt)}
                        </p>
                        {t.lastBody && <p className="mt-1 line-clamp-1 text-xs text-subtle">{t.lastBody}</p>}
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="p-5"><EmptyState title="No conversations yet" /></div>
              )}
            </Card>
            <Card title="Start a conversation">
              <ActionForm action={createThreadAction} submitLabel="Send" resetOnSuccess guardUnsaved={false}>
                {investorOptions.length === 1 ? <input type="hidden" name="investorId" value={investorOptions[0].value} /> : <SelectField label="Investor" name="investorId" required options={investorOptions} />}
                <SelectField label="Type" name="kind" required defaultValue="message" options={Object.entries(THREAD_KINDS).map(([value, label]) => ({ value, label }))} />
                <Field label="Subject" name="subject" required maxLength={200} />
                <Field label="Preferred meeting time (meeting requests)" name="meetingAt" type="datetime-local" />
                <TextArea label="Message" name="body" required rows={3} maxLength={5000} />
              </ActionForm>
            </Card>
          </div>
          <Card title={thread ? thread.thread.subject : "Conversation"} subtitle={thread ? `${THREAD_KINDS[thread.thread.kind as keyof typeof THREAD_KINDS]}${thread.thread.meetingAt ? ` · requested for ${formatDateTime(thread.thread.meetingAt)}` : ""}` : undefined} action={thread && !isUser ? <InlineAction action={closeThreadAction} hidden={{ threadId: thread.thread.id }} className="btn-ghost text-xs">{thread.thread.status === "open" ? "Close" : "Reopen"}</InlineAction> : undefined}>
            {thread ? (
              <div className="space-y-4">
                <ol className="max-h-[50vh] space-y-3 overflow-y-auto pr-1">
                  {thread.messages.map((m) => (
                    <li key={m.m.id} className={`rounded-xl border p-3 text-sm ${m.m.internal ? "border-gold/40 bg-gold/5" : m.authorRole === "user" ? "border-line-soft bg-ink-2" : "border-cyan/20 bg-cyan/5"}`}>
                      <p className="text-xs text-muted">
                        <strong className="text-fg-2">{m.author}</strong> · {humanize(m.authorRole === "user" ? "investor" : m.authorRole)} · {formatDateTime(m.m.createdAt)} {m.m.internal && <StatusBadge status="internal" label="Internal" />}
                      </p>
                      <p className="mt-1 whitespace-pre-wrap text-fg-2">{m.m.body}</p>
                    </li>
                  ))}
                </ol>
                <ActionForm action={postMessageAction} submitLabel="Reply" resetOnSuccess guardUnsaved={false}>
                  <input type="hidden" name="threadId" value={thread.thread.id} />
                  <TextArea label="Message" name="body" required rows={3} maxLength={5000} />
                  {!isUser && <Checkbox label="Internal note (not visible to the investor)" name="internal" />}
                </ActionForm>
              </div>
            ) : (
              <EmptyState title="Select a conversation" body="Choose a conversation on the left or start a new one." />
            )}
          </Card>
        </div>
      )}
      {(tab === "tickets" || mode === "tickets") && (
        <div className="grid gap-6 lg:grid-cols-[1fr_1.5fr]">
          <div className="space-y-4">
            <Card title="Tickets" padded={false}>
              {tickets.length ? (
                <ul className="divide-y divide-line-soft">
                  {tickets.map((t) => {
                    const breached = !["resolved", "closed"].includes(t.t.status) && new Date(t.t.slaDueAt) < new Date();
                    return (
                      <li key={t.t.id}>
                        <Link href={`${base}/${mode === "tickets" ? (isUser ? "support" : "queries") : "communication"}?ticket=${t.t.id}${mode === "all" ? "&tab=tickets" : ""}`} className={`block px-5 py-3 hover:bg-surface-2 ${t.t.id === ticketId ? "bg-surface-2" : ""}`}>
                          <p className="flex items-center justify-between gap-2 text-sm font-semibold text-fg">
                            <span className="truncate">
                              {t.t.code} · {t.t.subject}
                            </span>
                            <StatusBadge status={t.t.status} />
                          </p>
                          <p className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted">
                            {!isUser && <span>{t.investorName}</span>}
                            <StatusBadge status={t.t.priority} label={humanize(t.t.priority)} />
                            <span>SLA {formatDateTime(t.t.slaDueAt)}</span>
                            {breached && <StatusBadge status="overdue" label="SLA breached" />}
                            {t.t.escalatedAt && <StatusBadge status="exception" label="Escalated" />}
                          </p>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className="p-5"><EmptyState title="No tickets" /></div>
              )}
            </Card>
            <Card title="New ticket">
              <ActionForm action={createTicketAction} submitLabel="Create ticket" resetOnSuccess guardUnsaved={false}>
                {investorOptions.length === 1 ? <input type="hidden" name="investorId" value={investorOptions[0].value} /> : <SelectField label="Investor" name="investorId" required options={investorOptions} />}
                <div className="grid grid-cols-2 gap-3">
                  <SelectField label="Category" name="category" required defaultValue="other" options={Object.entries(TICKET_CATEGORIES).map(([value, label]) => ({ value, label }))} />
                  <SelectField label="Priority" name="priority" required defaultValue="normal" options={PRIORITIES.map((p) => ({ value: p, label: humanize(p) }))} />
                </div>
                <Field label="Subject" name="subject" required maxLength={200} />
                <TextArea label="Describe the issue" name="body" required rows={3} />
              </ActionForm>
            </Card>
          </div>
          <Card title={ticket ? `${ticket.ticket.code} · ${ticket.ticket.subject}` : "Ticket"} subtitle={ticket ? `${TICKET_CATEGORIES[ticket.ticket.category as keyof typeof TICKET_CATEGORIES]} · ${humanize(ticket.ticket.priority)} · response due ${formatDateTime(ticket.ticket.slaDueAt)}` : undefined}>
            {ticket ? (
              <div className="space-y-4">
                <ol className="max-h-[45vh] space-y-3 overflow-y-auto pr-1">
                  {ticket.messages.map((m) => (
                    <li key={m.m.id} className={`rounded-xl border p-3 text-sm ${m.m.internal ? "border-gold/40 bg-gold/5" : m.authorRole === "user" ? "border-line-soft bg-ink-2" : "border-cyan/20 bg-cyan/5"}`}>
                      <p className="text-xs text-muted">
                        <strong className="text-fg-2">{m.author}</strong> · {formatDateTime(m.m.createdAt)} {m.m.internal && <StatusBadge status="internal" label="Internal" />}
                      </p>
                      <p className="mt-1 whitespace-pre-wrap text-fg-2">{m.m.body}</p>
                    </li>
                  ))}
                </ol>
                <ActionForm action={replyTicketAction} submitLabel="Reply" resetOnSuccess guardUnsaved={false}>
                  <input type="hidden" name="ticketId" value={ticket.ticket.id} />
                  <TextArea label="Reply" name="body" required rows={3} />
                  {!isUser && <Checkbox label="Internal note" name="internal" />}
                </ActionForm>
                {!isUser && (
                  <div className="border-t border-line-soft pt-4">
                    <ActionForm action={updateTicketAction} submitLabel="Update ticket" guardUnsaved={false} submitClassName="btn-secondary">
                      <input type="hidden" name="ticketId" value={ticket.ticket.id} />
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                        <SelectField label="Status" name="status" defaultValue={ticket.ticket.status} options={["open", "in_progress", "awaiting_user", "resolved", "closed"].map((s) => ({ value: s, label: humanize(s) }))} />
                        <SelectField label="Priority" name="priority" defaultValue={ticket.ticket.priority} options={PRIORITIES.map((p) => ({ value: p, label: humanize(p) }))} />
                        {actor.role === "admin" && <SelectField label="Assignee" name="assignedTo" defaultValue={ticket.ticket.assignedTo} options={coordinators.map((c) => ({ value: c.id, label: c.name }))} />}
                      </div>
                      {actor.role === "coordinator" && <Checkbox label="Escalate to administrators" name="escalate" />}
                    </ActionForm>
                  </div>
                )}
              </div>
            ) : (
              <EmptyState title="Select a ticket" />
            )}
          </Card>
        </div>
      )}
    </>
  );
}

export async function StatementsView({ actor, sp, base }: { actor: Actor; sp: SP; base: string }) {
  const db = await getDb();
  const isUser = actor.role === "user";
  const investors = isUser ? null : await listInvestors(db, actor, { pageSize: 200 });
  const investorId = isUser ? actor.memberships[0]?.investorId : sp1(sp.investorId);
  if (!investorId)
    return (
      <>
        <PageHeader title="Statements" />
        {investors ? (
          <form method="get" className="card flex max-w-lg items-end gap-2 p-4">
            <label className="flex flex-1 flex-col gap-1">
              <span className="label">Investor</span>
              <select name="investorId" className="input" required>
                {investors.rows.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.legalName} ({i.code})
                  </option>
                ))}
              </select>
            </label>
            <button className="btn-primary">Open</button>
          </form>
        ) : (
          <EmptyState title="No investor account linked" />
        )}
      </>
    );
  const ags = await agreementsForInvestor(db, investorId);
  const period = sp1(sp.period) ?? "fy";
  const dp = defaultPeriod(period as "fy", ags.map((a) => a.startDate).filter(Boolean).sort()[0] ?? undefined);
  const month = sp1(sp.month);
  const monthRange = month && /^\d{4}-\d{2}$/.test(month) ? { from: `${month}-01`, to: monthEnd(`${month}-01`) } : null;
  const from = sp1(sp.from) ?? monthRange?.from ?? dp.from;
  const to = sp1(sp.to) ?? monthRange?.to ?? dp.to;
  const agreementId = sp1(sp.agreementId);
  let st: Awaited<ReturnType<typeof buildStatement>> | null = null;
  let error: string | null = null;
  try {
    st = await buildStatement(db, actor, { investorId, agreementId: agreementId ?? null, from, to, currency: sp1(sp.currency) });
  } catch (e) {
    error = isAppError(e) ? e.message : "Unable to build statement.";
  }
  const q = new URLSearchParams({ investorId, from, to, ...(agreementId ? { agreementId } : {}), ...(sp1(sp.currency) ? { currency: sp1(sp.currency)! } : {}) });
  return (
    <>
      <PageHeader
        title="Statements"
        subtitle={st ? `${st.investor.legalName} · ${st.agreement ? st.agreement.code : "Consolidated"} · ${formatDate(from)} – ${formatDate(to)}` : undefined}
        actions={
          st && (
            <>
              <a className="btn-secondary" href={`/api/v1/statements/export?${q}&format=pdf`}>PDF</a>
              <a className="btn-secondary" href={`/api/v1/statements/export?${q}&format=xlsx`}>Excel</a>
              <a className="btn-secondary" href={`/api/v1/statements/export?${q}&format=csv`}>CSV</a>
            </>
          )
        }
      />
      <form method="get" action={`${base}/statements`} className="no-print mb-6 flex flex-wrap items-end gap-2">
        {!isUser && <input type="hidden" name="investorId" value={investorId} />}
        <label className="flex flex-col gap-1">
          <span className="label">Agreement</span>
          <select name="agreementId" defaultValue={agreementId ?? ""} className="input">
            <option value="">Consolidated</option>
            {ags.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} ({a.currency})
              </option>
            ))}
          </select>
        </label>
        {!agreementId && (
          <label className="flex flex-col gap-1">
            <span className="label">Currency</span>
            <select name="currency" defaultValue={sp1(sp.currency) ?? ""} className="input">
              <option value="">Default</option>
              {[...new Set(ags.map((a) => a.currency))].map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="flex flex-col gap-1">
          <span className="label">Period</span>
          <select name="period" defaultValue={period} className="input">
            <option value="fy">Current financial year</option>
            <option value="last_fy">Previous financial year</option>
            <option value="all">Since inception</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="label">From</span>
          <input type="date" name="from" defaultValue={sp1(sp.from)} className="input" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="label">To</span>
          <input type="date" name="to" defaultValue={sp1(sp.to)} className="input" />
        </label>
        <button className="btn-primary">Apply</button>
      </form>
      {error && <Notice tone="error">{error}</Notice>}
      {st && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            {[
              ["Opening balance", st.opening.total],
              ["Capital received", st.totals.capitalReceived],
              ["Interest accrued", st.totals.interestAccrued],
              ["Principal repaid", st.totals.principalRepaid],
              ["Interest paid (gross)", st.totals.interestPaid],
              ["Cash paid to you", st.totals.cashPaid],
              ["Tax withheld", st.totals.taxWithheld],
              ["Closing balance", st.closing.total],
            ].map(([k, v]) => (
              <div key={k} className="card p-4">
                <p className="label">{k}</p>
                <p className="mt-1 text-lg font-bold tabular-nums">{formatMoney(v, st!.currency)}</p>
              </div>
            ))}
          </div>
          <Notice tone={st.reconciled ? "success" : "error"} title={st.reconciled ? "Reconciled to the ledger" : "Reconciliation mismatch"}>
            Closing balance = opening balance + listed movements{st.reconciled ? ", and equals the posted ledger balance" : " but differs from the ledger — please contact support"} as of {formatDate(to)}. Closing: principal {formatMoney(st.closing.principal, st.currency)}, interest {formatMoney(st.closing.interest, st.currency)}, charges {formatMoney(st.closing.charges, st.currency)}.
          </Notice>
          <div className="table-wrap max-h-[65vh]">
            <table className="data-table">
              <thead>
                <tr>
                  {STATEMENT_COLUMNS.map((c) => (
                    <th key={c.key} className={c.numeric ? "text-right" : ""}>
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {statementRows(st, true).map((r, i) => (
                  <tr key={i} className={i === 0 || r.category === "Closing balance" ? "font-semibold" : ""}>
                    {STATEMENT_COLUMNS.map((c) => (
                      <td key={c.key} className={c.numeric ? "num" : ""}>
                        {r[c.key] ?? ""}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-subtle">Statements include posted, verified ledger entries only. Projected schedule amounts are excluded. Generated {formatDateTime(st.generatedAt)}.</p>
        </div>
      )}
    </>
  );
}

export async function ReportsView({ actor, sp, base }: { actor: Actor; sp: SP; base: string }) {
  const db = await getDb();
  const reports = availableReports(actor);
  const key = sp1(sp.report) ?? reports[0]?.key;
  const entities = await listEntities(db);
  const coordinators = actor.role === "admin" ? await activeCoordinatorOptions(db) : [];
  const params: ReportParams = {
    from: sp1(sp.from),
    to: sp1(sp.to),
    asOf: sp1(sp.asOf),
    entityId: sp1(sp.entityId),
    currency: sp1(sp.currency),
    status: sp1(sp.status),
    coordinatorId: sp1(sp.coordinatorId),
    days: sp1(sp.days) ? Number(sp1(sp.days)) : undefined,
  };
  const res = key && key !== "scenario" ? await runReport(db, actor, key, params) : null;
  const def = reports.find((r) => r.key === key);
  const scenario =
    key === "scenario"
      ? await runScenario(db, actor, {
          horizonDays: (Number(sp1(sp.horizon) ?? 90) as 90) || 90,
          rateShockBps: Number(sp1(sp.shock) ?? 0),
          prepaymentPct: Number(sp1(sp.prepay) ?? 0),
          extensionMonths: Number(sp1(sp.extend) ?? 0),
          refinanceRate: sp1(sp.refi) ? String(Number(sp1(sp.refi)) / 100) : null,
          currency: sp1(sp.currency),
        })
      : null;
  const qs = new URLSearchParams(Object.entries(sp).filter(([, v]) => typeof v === "string" && v) as [string, string][]).toString();
  return (
    <>
      <PageHeader title="Reports" subtitle="Every report applies your access scope, states its as-of date, and exports with the same row-level permissions." />
      <div className="grid gap-6 lg:grid-cols-[240px_1fr]">
        <nav className="space-y-1" aria-label="Reports">
          {reports.map((r) => (
            <Link key={r.key} href={`${base}/reports?report=${r.key}`} aria-current={r.key === key ? "page" : undefined} className={`block rounded-lg px-3 py-2 text-sm ${r.key === key ? "bg-cyan/15 text-fg" : "text-muted hover:bg-surface-2 hover:text-fg"}`}>
              {r.title}
            </Link>
          ))}
          <Link href={`${base}/reports?report=scenario`} aria-current={key === "scenario" ? "page" : undefined} className={`block rounded-lg px-3 py-2 text-sm ${key === "scenario" ? "bg-cyan/15 text-fg" : "text-muted hover:bg-surface-2 hover:text-fg"}`}>
            Scenario forecast
          </Link>
        </nav>
        <div className="min-w-0">
          {res && def && (
            <Card
              title={res.title}
              subtitle={res.description}
              action={
                <div className="flex gap-2">
                  {(["csv", "xlsx", "pdf"] as const).map((f) => (
                    <a key={f} className="btn-secondary text-xs" href={`/api/v1/reports/${key}/export?${qs}&format=${f}`}>
                      {f.toUpperCase()}
                    </a>
                  ))}
                </div>
              }
            >
              <form method="get" className="no-print mb-4 flex flex-wrap items-end gap-2">
                <input type="hidden" name="report" value={key} />
                {def.filters.includes("asOf") && (
                  <label className="flex flex-col gap-1"><span className="label">As of</span><input type="date" name="asOf" defaultValue={params.asOf} className="input" /></label>
                )}
                {def.filters.includes("from") && (
                  <>
                    <label className="flex flex-col gap-1"><span className="label">From</span><input type="date" name="from" defaultValue={params.from} className="input" /></label>
                    <label className="flex flex-col gap-1"><span className="label">To</span><input type="date" name="to" defaultValue={params.to} className="input" /></label>
                  </>
                )}
                {def.filters.includes("days") && <SelectFilter name="days" label="Window" value={sp1(sp.days)} options={[30, 90, 180, 365].map((d) => ({ value: String(d), label: `${d} days` }))} />}
                {def.filters.includes("entityId") && <SelectFilter name="entityId" label="Entity" value={params.entityId} options={entities.map((e) => ({ value: e.id, label: e.code }))} />}
                {def.filters.includes("currency") && <SelectFilter name="currency" label="Currency" value={params.currency} options={SUPPORTED_CURRENCIES.map((c) => ({ value: c, label: c }))} />}
                {def.filters.includes("coordinatorId") && actor.role === "admin" && <SelectFilter name="coordinatorId" label="Coordinator" value={params.coordinatorId} options={coordinators.map((c) => ({ value: c.id, label: c.name }))} />}
                {def.filters.includes("status") && <SelectFilter name="status" label="Status" value={params.status} options={[{ value: "live", label: "Live" }, { value: "closed", label: "Closed" }, { value: "unmatched", label: "Unmatched" }, { value: "matched", label: "Matched" }]} />}
                <button className="btn-primary">Run</button>
              </form>
              <div className="mb-3 space-y-0.5 text-xs text-muted">{res.meta.map((m) => <p key={m}>{m}</p>)}</div>
              {res.rows.length ? (
                <div className="table-wrap max-h-[60vh]">
                  <table className="data-table">
                    <thead>
                      <tr>{res.columns.map((c) => <th key={c.key} className={c.numeric ? "text-right" : ""}>{c.label}</th>)}</tr>
                    </thead>
                    <tbody>
                      {res.rows.map((r, i) => (
                        <tr key={i}>{res.columns.map((c) => <td key={c.key} className={c.numeric ? "num" : ""}>{c.numeric && r[c.key] !== null && r[c.key] !== undefined && /^-?\d+(\.\d+)?$/.test(String(r[c.key])) && !["seq", "agreements", "days", "investors", "open_tickets", "open_tasks", "entry_no", "rate"].includes(c.key) ? formatMoney(String(r[c.key]), String(r.currency ?? "INR"), { symbol: false }) : String(r[c.key] ?? "—")}</td>)}</tr>
                      ))}
                      {res.totals && (
                        <tr className="font-semibold">{res.columns.map((c) => <td key={c.key} className={c.numeric ? "num" : ""}>{res.totals![c.key] !== undefined ? (c.numeric ? formatMoney(String(res.totals![c.key]), "INR", { symbol: false }) : String(res.totals![c.key])) : ""}</td>)}</tr>
                      )}
                    </tbody>
                  </table>
                </div>
              ) : (
                <EmptyState title="No rows for these filters" />
              )}
              {res.totals && <p className="mt-2 text-xs text-subtle">Totals add rows of the same currency only when a currency filter is applied; mixed-currency totals are indicative.</p>}
            </Card>
          )}
          {scenario && (
            <Card title="Scenario forecast" subtitle="Isolated what-if projection — never posts to the ledger">
              <form method="get" className="no-print mb-4 flex flex-wrap items-end gap-2">
                <input type="hidden" name="report" value="scenario" />
                <SelectFilter name="horizon" label="Horizon" value={sp1(sp.horizon) ?? "90"} options={[30, 90, 180, 365].map((d) => ({ value: String(d), label: `${d} days` }))} />
                <label className="flex flex-col gap-1"><span className="label">Rate shock (bps)</span><input name="shock" type="number" defaultValue={sp1(sp.shock) ?? "0"} className="input w-28" /></label>
                <label className="flex flex-col gap-1"><span className="label">Prepay today (%)</span><input name="prepay" type="number" min={0} max={100} defaultValue={sp1(sp.prepay) ?? "0"} className="input w-28" /></label>
                <label className="flex flex-col gap-1"><span className="label">Extend (months)</span><input name="extend" type="number" min={0} max={60} defaultValue={sp1(sp.extend) ?? "0"} className="input w-28" /></label>
                <label className="flex flex-col gap-1"><span className="label">Refinance at (%)</span><input name="refi" type="number" step="0.01" defaultValue={sp1(sp.refi)} className="input w-28" /></label>
                <SelectFilter name="currency" label="Currency" value={sp1(sp.currency)} options={SUPPORTED_CURRENCIES.map((c) => ({ value: c, label: c }))} />
                <button className="btn-primary">Run scenario</button>
              </form>
              <ul className="mb-4 list-disc space-y-0.5 pl-4 text-xs text-muted">{scenario.assumptions.map((a) => <li key={a}>{a}</li>)}</ul>
              {[...new Set(scenario.rows.map((r) => r.currency))].map((c) => (
                <div key={c} className="mb-6">
                  <MoneyChart
                    title={`Scenario ${c}`}
                    currency={c}
                    rangeFilter={false}
                    data={scenario.rows.filter((r) => r.currency === c).map((r) => ({ month: r.month, base: String(Number(r.basePrincipal) + Number(r.baseInterest)), scenario: String(Number(r.scenarioPrincipal) + Number(r.scenarioInterest)) }))}
                    series={[{ key: "base", label: "Contractual (base)" }, { key: "scenario", label: "Scenario", projected: true, color: "#E6B85C" }]}
                  />
                </div>
              ))}
              <DataTable
                basePath={`${base}/reports`}
                rows={scenario.rows}
                rowKey={(r) => r.currency + r.month}
                columns={[
                  { key: "month", label: "Month" },
                  { key: "currency", label: "Cur" },
                  { key: "basePrincipal", label: "Base principal", numeric: true, render: (r) => <Money value={r.basePrincipal} currency={r.currency} /> },
                  { key: "baseInterest", label: "Base interest", numeric: true, render: (r) => <Money value={r.baseInterest} currency={r.currency} /> },
                  { key: "scenarioPrincipal", label: "Scenario principal", numeric: true, render: (r) => <Money value={r.scenarioPrincipal} currency={r.currency} /> },
                  { key: "scenarioInterest", label: "Scenario interest", numeric: true, render: (r) => <Money value={r.scenarioInterest} currency={r.currency} /> },
                  { key: "delta", label: "Δ total", numeric: true, render: (r) => <Money value={r.delta} currency={r.currency} sign /> },
                ]}
                empty={<EmptyState title="No obligations in this horizon" />}
              />
            </Card>
          )}
          {!res && !scenario && <EmptyState title="No reports available for your role" />}
        </div>
      </div>
    </>
  );
}

export async function NotificationsView({ actor }: { actor: Actor }) {
  const db = await getDb();
  const items = await listInApp(db, actor.userId, 100);
  const prefs = await db.select().from(notificationPreferences).where(eq(notificationPreferences.userId, actor.userId));
  const enabled = (ev: string, ch: string) => prefs.find((p) => p.eventType === ev && p.channel === ch)?.enabled ?? (ch === "in_app" || ch === "email");
  return (
    <>
      <PageHeader title="Notifications" actions={<InlineAction action={markReadAction}>Mark all read</InlineAction>} />
      <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
        <Card title="Recent" padded={false}>
          {items.length ? (
            <ul className="divide-y divide-line-soft">
              {items.map((n) => (
                <li key={n.id} className="px-5 py-3">
                  <p className="flex items-center gap-2 text-sm font-semibold text-fg">
                    {!n.readAt && <span className="h-2 w-2 rounded-full bg-cyan" aria-label="Unread" />}
                    {n.link ? <Link className="hover:underline" href={n.link}>{n.title}</Link> : n.title}
                  </p>
                  <p className="mt-0.5 text-sm text-fg-2">{n.body}</p>
                  <p className="mt-0.5 text-xs text-subtle">{formatDateTime(n.createdAt)}</p>
                </li>
              ))}
            </ul>
          ) : (
            <div className="p-5"><EmptyState title="You're all caught up" /></div>
          )}
        </Card>
        <Card title="Channel preferences" subtitle="Email, WhatsApp and SMS never include financial amounts — sign in to view details.">
          <div className="space-y-3">
            {(Object.keys(EVENT_LABELS) as EventType[]).map((ev) => (
              <details key={ev} className="rounded-lg border border-line-soft p-3">
                <summary className="cursor-pointer text-sm font-medium">{EVENT_LABELS[ev]}</summary>
                <ActionForm action={notificationPrefAction} submitLabel="Save" guardUnsaved={false} submitClassName="btn-secondary mt-2">
                  <input type="hidden" name="eventType" value={ev} />
                  <div className="mt-2 flex flex-wrap gap-4">
                    {CHANNELS.map((ch) => (
                      <label key={ch} className="flex items-center gap-1.5 text-sm">
                        <input type="checkbox" name={`ch_${ch}`} defaultChecked={enabled(ev, ch)} className="accent-[var(--color-cyan)]" /> {humanize(ch === "in_app" ? "in-app" : ch)}
                      </label>
                    ))}
                  </div>
                </ActionForm>
              </details>
            ))}
          </div>
        </Card>
      </div>
    </>
  );
}

