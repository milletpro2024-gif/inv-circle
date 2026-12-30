import Link from "next/link";
import { notFound } from "next/navigation";
import { Plus, PencilLine } from "lucide-react";
import { getDb } from "@/db/client";
import { getAgreement, listAgreements, STATUS_LABELS, termsSummary, type AgreementStatus, LIVE_STATUSES } from "@/server/agreements";
import { listEntities, listInvestors } from "@/server/investors";
import { unpostedAccrual } from "@/server/accruals";
import { CATEGORY_LABELS } from "@/server/ledger";
import { DOC_CATEGORIES } from "@/server/documents";
import { isAppError } from "@/server/errors";
import { can, type Actor } from "@/server/rbac";
import { Card, DataTable, DL, DateText, EmptyState, FilterBar, Kpi, Money, Notice, PageHeader, Rate, SelectFilter, StatusBadge, Tabs, humanize, sp1, ProgressBar } from "@/components/ui";
import { ActionForm, Field, SelectField, TextArea, Checkbox } from "@/components/forms";
import { TermsBuilder } from "@/components/terms-builder";
import { PaymentForm } from "@/components/payment-form";
import { UploadDocument } from "@/components/upload";
import { DocumentTable } from "./investors";
import {
  acceptAgreementAction,
  amendAgreementAction,
  cancelAgreementAction,
  capitalisationAction,
  createAgreementAction,
  disbursementAction,
  markSignedAction,
  paymentPreviewAction,
  previewTermsAction,
  recordPaymentAction,
  reversalAction,
  settlementAction,
  submitAgreementAction,
  waiverAction,
  adjustmentAction,
  updateDraftAction,
} from "@/app/actions/ops";
import { BASIS_LABELS, DAY_COUNT_LABELS, PATTERN_LABELS, REGIME_LABELS } from "@/domain/interest";
import { dec, formatMoney, SUPPORTED_CURRENCIES } from "@/domain/money";
import { addDays, formatDateTime, today } from "@/domain/dates";

type SP = Record<string, string | string[] | undefined>;

export async function AgreementsList({ actor, sp, base, title = "Agreements" }: { actor: Actor; sp: SP; base: string; title?: string }) {
  const db = await getDb();
  const entities = actor.role === "user" ? [] : await listEntities(db);
  const page = Number(sp1(sp.page) ?? 1);
  const res = await listAgreements(db, actor, {
    q: sp1(sp.q),
    status: sp1(sp.status),
    entityId: sp1(sp.entityId),
    currency: sp1(sp.currency),
    maturingWithinDays: sp1(sp.maturing) ? Number(sp1(sp.maturing)) : undefined,
    page,
    sort: (sp1(sp.sort) as "code") ?? "code",
    dir: sp.dir === "desc" ? "desc" : "asc",
  });
  return (
    <>
      <PageHeader
        title={title}
        subtitle={`${res.total} agreement${res.total === 1 ? "" : "s"}`}
        actions={
          actor.role !== "user" ? (
            <Link href={`${base}/agreements/new`} className="btn-primary">
              <Plus size={16} /> {actor.role === "admin" ? "New agreement" : "Draft agreement"}
            </Link>
          ) : undefined
        }
      />
      <FilterBar action={`${base}/agreements`} q={sp1(sp.q)} placeholder="Search code, investor, purpose…">
        <SelectFilter name="status" label="Status" value={sp1(sp.status)} options={[{ value: "live", label: "All live" }, ...Object.entries(STATUS_LABELS).map(([value, label]) => ({ value, label }))]} />
        {actor.role !== "user" && <SelectFilter name="entityId" label="Entity" value={sp1(sp.entityId)} options={entities.map((e) => ({ value: e.id, label: e.code }))} />}
        <SelectFilter name="currency" label="Currency" value={sp1(sp.currency)} options={SUPPORTED_CURRENCIES.map((c) => ({ value: c, label: c }))} />
        <SelectFilter name="maturing" label="Maturing within" value={sp1(sp.maturing)} options={[{ value: "30", label: "30 days" }, { value: "90", label: "90 days" }, { value: "180", label: "180 days" }]} />
      </FilterBar>
      <DataTable
        caption="Agreements"
        basePath={`${base}/agreements`}
        sp={sp}
        rows={res.rows}
        total={res.total}
        page={page}
        pageSize={res.pageSize}
        rowKey={(r) => r.id}
        rowHref={(r) => `${base}/agreements/${r.id}`}
        empty={<EmptyState title="No agreements match" body={actor.role === "user" ? "Approved agreements will appear here." : "Adjust the filters or create an agreement."} />}
        columns={[
          { key: "code", label: "Agreement", sortable: true, nowrap: true },
          ...(actor.role !== "user" ? [{ key: "investorName", label: "Investor", className: "min-w-[11rem]", render: (r: (typeof res.rows)[number]) => r.investorName }] : []),
          { key: "entityCode", label: "Entity", nowrap: true, hideBelow: "2xl" as const },
          { key: "status", label: "Status", sortable: true, nowrap: true, render: (r) => <StatusBadge status={r.status} label={STATUS_LABELS[r.status as AgreementStatus]} /> },
          { key: "rate", label: "Rate", numeric: true, hideBelow: "xl" as const, render: (r) => <Rate value={r.rate} period={r.ratePeriod} /> },
          { key: "maturityDate", label: "Maturity", sortable: true, nowrap: true, hideBelow: "xl" as const, render: (r) => <DateText value={r.maturityDate} /> },
          { key: "nextDue", label: "Next due", nowrap: true, render: (r) => <DateText value={r.nextDue} /> },
          { key: "facilityAmount", label: "Facility", numeric: true, sortable: true, hideBelow: "xl" as const, render: (r) => <Money value={r.facilityAmount} currency={r.currency} /> },
          { key: "outstanding", label: "Principal o/s", numeric: true, render: (r) => <Money value={r.outstanding} currency={r.currency} /> },
        ]}
      />
    </>
  );
}

export async function NewAgreement({ actor, sp, base }: { actor: Actor; sp: SP; base: string }) {
  const db = await getDb();
  const [inv, entities] = await Promise.all([listInvestors(db, actor, { pageSize: 200, status: actor.role === "admin" ? "active" : undefined }), listEntities(db)]);
  return (
    <>
      <PageHeader
        title={actor.role === "admin" ? "New funding agreement" : "Draft funding agreement"}
        subtitle="Terms are validated for compatible combinations. The projected schedule updates as you type and is not a guarantee of returns."
        crumbs={[{ href: `${base}/agreements`, label: "Agreements" }]}
      />
      <TermsBuilder
        mode="create"
        action={createAgreementAction}
        preview={previewTermsAction}
        investors={inv.rows.map((i) => ({ value: i.id, label: `${i.legalName} (${i.code})` }))}
        entities={entities.map((e) => ({ value: e.id, label: `${e.code} — ${e.name}` }))}
        hidden={sp1(sp.investorId) ? { investorId: sp1(sp.investorId)! } : undefined}
        submitLabel={actor.role === "admin" ? "Submit for approval" : "Save draft"}
      />
    </>
  );
}

export async function AmendAgreement({ actor, id, base }: { actor: Actor; id: string; base: string }) {
  const d = await loadOr404(actor, id);
  const draft = d.agreement.status === "draft";
  return (
    <>
      <PageHeader
        title={draft ? `Edit draft ${d.agreement.code}` : `Amend ${d.agreement.code}`}
        subtitle={draft ? "Drafts can be edited freely until submitted." : "A new version is created and applies from its effective date after approval. Posted history is never rewritten."}
        crumbs={[{ href: `${base}/agreements`, label: "Agreements" }, { href: `${base}/agreements/${id}`, label: d.agreement.code }]}
      />
      <TermsBuilder mode={draft ? "draft" : "amend"} action={draft ? updateDraftAction : amendAgreementAction} preview={previewTermsAction} initial={d.terms} hidden={{ agreementId: id }} submitLabel={draft ? "Save draft" : "Submit amendment"} />
    </>
  );
}

async function loadOr404(actor: Actor, id: string) {
  const db = await getDb();
  try {
    return await getAgreement(db, actor, id);
  } catch (e) {
    if (isAppError(e) && e.code === "not_found") notFound();
    throw e;
  }
}

export async function AgreementDetail({ actor, id, sp, base }: { actor: Actor; id: string; sp: SP; base: string }) {
  const db = await getDb();
  const d = await loadOr404(actor, id);
  const a = d.agreement;
  const t = d.terms;
  const grace = t?.repayment?.graceDays ?? 0;
  const cur = a.currency;
  const tab = sp1(sp.tab) ?? "overview";
  const unposted = LIVE_STATUSES.includes(a.status as AgreementStatus) ? await unpostedAccrual(db, id) : "0.00";
  const isAdmin = actor.role === "admin";
  const isUser = actor.role === "user";
  const advanced = d.transactions.filter((x) => x.category === "capital_receipt");
  const repaidPrincipal = d.instalments.reduce((s, i) => s.plus(i.principalPaid), dec(0));
  const contracted = dec(t.principal);
  const nextInst = d.instalments.find((i) => ["upcoming", "due", "partially_paid", "overdue"].includes(i.status));
  const currentRate = d.rates.filter((r) => r.effectiveFrom <= today()).at(-1)?.annualRate;
  const tabs = [
    { key: "overview", label: "Overview" },
    { key: "schedule", label: "Schedule", count: d.instalments.length },
    { key: "transactions", label: "Transactions", count: d.transactions.length },
    { key: "rates", label: "Rate history", count: d.rates.length },
    { key: "versions", label: "Versions & amendments", count: d.versions.length },
    { key: "documents", label: "Documents", count: d.documents.length },
    ...(!isUser ? [{ key: "actions", label: "Actions" }] : []),
  ];
  return (
    <>
      <PageHeader
        title={`${a.code}${!isUser ? ` · ${d.investor.legalName}` : ""}`}
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            <StatusBadge status={a.status} label={STATUS_LABELS[a.status as AgreementStatus]} /> {d.entity.code} · {cur} · {termsSummary(t)} · v{d.current.versionNo}
          </span>
        }
        crumbs={[{ href: `${base}/agreements`, label: "Agreements" }]}
        actions={
          <>
            {a.status === "funding_pending" && actor.role === "admin" && (
              <Link className="btn-primary" href={`${base}/agreements/${id}?tab=actions#record-receipt`}>
                Record capital receipt
              </Link>
            )}
            <a className="btn-secondary" href={`/api/v1/statements/export?investorId=${a.investorId}&agreementId=${a.id}&format=pdf`}>
              Statement PDF
            </a>
            {!isUser && (can(actor, "agreements.amend") || a.status === "draft") && !["cancelled", "closed", "pending_approval"].includes(a.status) && (
              <Link className="btn-secondary" href={`${base}/agreements/${id}/amend`}>
                <PencilLine size={16} /> {a.status === "draft" ? "Edit draft" : "Amend"}
              </Link>
            )}
          </>
        }
      />
      {a.status === "pending_acceptance" && isUser && (
        <div className="mb-6">
          <Card title="Review and accept this agreement">
            <p className="mb-3 text-sm text-muted">
              Please review the terms, schedule and documents. Acceptance is recorded with your name, time, IP address and a SHA-256 checksum of the approved terms (version {d.current.versionNo}). This is a lending agreement: it does not confer equity ownership, and projected amounts are not guaranteed.
            </p>
            <ActionForm action={acceptAgreementAction} submitLabel="Accept agreement" guardUnsaved={false}>
              <input type="hidden" name="agreementId" value={id} />
              <Field label='Type "I ACCEPT" to confirm' name="confirm" required />
            </ActionForm>
          </Card>
        </div>
      )}
      {a.status === "pending_approval" && <div className="mb-4"><Notice tone="warn" title="Awaiting checker approval">Financial terms take effect only after an authorised checker approves them.</Notice></div>}
      <Tabs base={`${base}/agreements/${id}`} active={tab} tabs={tabs} />

      {tab === "overview" && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <Kpi label="Principal outstanding" value={d.balances.principal} currency={cur} tone="cyan" sub="Posted ledger balance" />
            <Kpi label="Interest payable" value={d.balances.interestPayable} currency={cur} tone="gold" sub={`Accrued & unpaid · +${formatMoney(unposted, cur)} accruing since last posting`} />
            <Kpi label="Charges payable" value={dec(d.balances.penaltyPayable).plus(d.balances.feesPayable).toFixed(2)} currency={cur} tone="rose" sub="Default interest and fees" />
            <Kpi label="Next instalment" value={nextInst ? dec(nextInst.totalDue).minus(nextInst.principalPaid).minus(nextInst.interestPaid).minus(nextInst.feesPaid).toFixed(2) : "0"} currency={cur} tone="emerald" sub={nextInst ? <>Due <DateText value={nextInst.dueDate} /> · <StatusBadge status={nextInst.status} /></> : "Nothing scheduled"} />
          </div>
          <div className="grid gap-6 lg:grid-cols-3">
            <Card title="Contract terms" className="lg:col-span-2">
              <DL
                cols={3}
                items={[
                  ["Investor", isUser ? d.investor.legalName : <Link className="text-cyan" href={`${base}/investors/${d.investor.id}`}>{d.investor.legalName}</Link>],
                  ["Borrowing entity", `${d.entity.code} — ${d.entity.name}`],
                  ["Purpose", a.purpose],
                  ["Principal (gross)", <Money key="p" value={t.principal} currency={cur} />],
                  ["Start", <DateText key="s" value={t.startDate} />],
                  ["Maturity", <DateText key="m" value={t.maturityDate} />],
                  ["Calculation basis", BASIS_LABELS[t.interest.basis]],
                  ["Rate regime", REGIME_LABELS[t.interest.regime.kind]],
                  ["Current rate", <Rate key="r" value={currentRate} period={t.interest.regime.kind === "fixed" ? t.interest.regime.period : null} />],
                  ["Day count", DAY_COUNT_LABELS[t.interest.dayCount]],
                  ["Compounding", humanize(t.interest.compounding)],
                  ["Interest paid", humanize(t.interest.interestPayment)],
                  ["Repayment", `${PATTERN_LABELS[t.repayment.pattern]} · ${humanize(t.repayment.frequency)}`],
                  ["Moratorium", t.repayment.moratorium?.months ? `${t.repayment.moratorium.months} months (${t.repayment.moratorium.type}, ${t.repayment.moratorium.interestTreatment})` : "None"],
                  ["Payment window", grace > 0 ? `Due date + ${grace} day${grace === 1 ? "" : "s"}; overdue after that` : "On the due date"],
                  ["Default interest", t.interest.overdue ? (t.interest.overdue.kind === "rate" ? `${dec(t.interest.overdue.annualRate).times(100).toFixed(2)}% p.a. after ${t.interest.overdue.graceDays} days` : `${formatMoney(t.interest.overdue.amount, cur)} after ${t.interest.overdue.graceDays} days`) : "None"],
                  ["Allocation order", t.repayment.allocationOrder.join(" → ")],
                  ["Upfront discount", t.interest.upfrontDiscount ? <Money key="u" value={t.interest.upfrontDiscount} currency={cur} /> : "None"],
                  ["Prepayment", t.prepayment ? (t.prepayment.allowed ? `Allowed${t.prepayment.lockInMonths ? ` after ${t.prepayment.lockInMonths} months` : ""}` : "Not permitted") : "—"],
                  ["Collateral", t.collateral],
                ]}
              />
            </Card>
            <Card title="Repayment progress">
              <ProgressBar value={contracted.gt(0) ? Number(repaidPrincipal.div(contracted).times(100).toFixed(2)) : 0} label="Principal repaid" />
              <div className="mt-4 space-y-2 text-sm">
                <p className="flex justify-between"><span className="text-muted">Capital advanced</span><Money value={advanced.length ? d.disbursements.filter((x) => x.status === "posted").reduce((s, x) => s.plus(x.grossAmount), dec(0)).toFixed(2) : "0"} currency={cur} /></p>
                <p className="flex justify-between"><span className="text-muted">Principal repaid</span><Money value={repaidPrincipal.toFixed(2)} currency={cur} /></p>
                <p className="flex justify-between"><span className="text-muted">Projected total interest</span><Money value={String((d.schedule?.summary as { totals?: { interest?: string } })?.totals?.interest ?? "0")} currency={cur} /></p>
              </div>
              <p className="mt-3 text-xs text-subtle">Projected amounts come from the contractual schedule and are not guaranteed.</p>
            </Card>
          </div>
          <Card title="Status history">
            <ol className="space-y-1.5 text-sm">
              {d.history.map((h) => (
                <li key={h.id} className="flex flex-wrap items-center gap-2">
                  <span className="w-36 text-xs text-muted">{formatDateTime(h.createdAt)}</span>
                  <StatusBadge status={h.toStatus} label={STATUS_LABELS[h.toStatus as AgreementStatus]} />
                  <span className="text-muted">{h.reason}</span>
                </li>
              ))}
            </ol>
          </Card>
        </div>
      )}

      {tab === "schedule" && (
        <Card title="Repayment schedule" subtitle="Projected obligations from the approved contract; paid amounts come from posted, allocated repayments." padded={false}>
          {d.instalments.length ? (
            <div className="table-wrap rounded-none border-0">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>{grace > 0 ? "Pay between" : "Due"}</th>
                    <th className="hidden text-right 2xl:table-cell">Rate</th>
                    <th className="hidden text-right xl:table-cell">Opening</th>
                    <th className="text-right">Principal</th>
                    <th className="text-right">Interest</th>
                    <th className="text-right">Total due</th>
                    <th className="hidden text-right xl:table-cell">Paid</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {d.instalments.map((i) => {
                    const paid = dec(i.principalPaid).plus(i.interestPaid).plus(i.feesPaid).plus(i.waived);
                    const flags = (i.breakdown as { flags?: string[] })?.flags ?? [];
                    return (
                      <tr key={i.id}>
                        <td>{i.seq}</td>
                        <td className="whitespace-nowrap">
                          <span className="font-medium text-fg">
                            <DateText value={i.dueDate} />
                            {grace > 0 && <> – <DateText value={addDays(i.dueDate, grace)} /></>}
                          </span>
                          {flags.includes("business_day_adjusted") && <span className="ml-1 text-xs text-subtle" title="Moved by business-day rule">*</span>}
                          {flags.includes("interest_overridden") && <span className="ml-1 text-xs text-gold" title="Amount set by an admin">edited</span>}
                          <span className="block text-[11px] text-subtle">
                            Period <DateText value={i.periodStart} /> – <DateText value={i.periodEnd} />
                          </span>
                        </td>
                        <td className="num hidden 2xl:table-cell"><Rate value={i.rate} period={t.interest.regime.kind === "fixed" ? t.interest.regime.period : null} /></td>
                        <td className="num hidden xl:table-cell"><Money value={i.openingPrincipal} currency={cur} /></td>
                        <td className="num"><Money value={i.principalDue} currency={cur} /></td>
                        <td className="num">
                          <details>
                            <summary className="cursor-pointer list-none"><Money value={i.interestDue} currency={cur} /></summary>
                            <div className="mt-1 space-y-0.5 text-left text-[11px] text-muted">
                              {((i.breakdown as { parts?: { start: string; end: string; days: number; balance: string; rate: string; interest: string; note?: string }[] })?.parts ?? []).map((p, k) => (
                                <p key={k}>{p.start}→{p.end}: {p.days}d × {formatMoney(p.balance, cur, { symbol: false })} × {(Number(p.rate) * 100).toFixed(4)}% = {Number(p.interest).toFixed(4)}{p.note ? ` (${p.note})` : ""}</p>
                              ))}
                            </div>
                          </details>
                        </td>
                        <td className="num font-semibold text-fg"><Money value={i.totalDue} currency={cur} /></td>
                        <td className="num hidden xl:table-cell"><Money value={paid.toFixed(2)} currency={cur} /></td>
                        <td className="whitespace-nowrap"><StatusBadge status={i.status} />{i.preserved && <span className="ml-1 text-[10px] text-subtle">(prior version)</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="p-5"><EmptyState title="No schedule yet" body="A schedule is generated when the agreement is approved." /></div>
          )}
          {d.schedule && (
            <details className="border-t border-line-soft p-5 text-xs text-muted">
              <summary className="cursor-pointer text-fg-2">Calculation assumptions (rule version and conventions)</summary>
              <ul className="mt-2 list-disc space-y-1 pl-4">{((d.schedule.summary as { assumptions?: string[] }).assumptions ?? []).map((x) => <li key={x}>{x}</li>)}</ul>
            </details>
          )}
        </Card>
      )}

      {tab === "transactions" && (
        <div className="space-y-6">
          <DataTable
            caption="Posted ledger entries"
            basePath={`${base}/agreements/${id}`}
            rows={d.transactions}
            rowKey={(r) => r.id}
            empty={<EmptyState title="No posted transactions yet" />}
            columns={[
              { key: "entryNo", label: "#" },
              { key: "effectiveDate", label: "Effective", nowrap: true, render: (r) => <DateText value={r.effectiveDate} /> },
              { key: "category", label: "Type", render: (r) => CATEGORY_LABELS[r.category] ?? r.category },
              { key: "description", label: "Description" },
              { key: "reference", label: "Reference", hideBelow: "xl" as const },
              { key: "reconciliationStatus", label: "Bank match", nowrap: true, render: (r) => (r.reconciliationStatus === "not_applicable" ? "—" : <StatusBadge status={r.reconciliationStatus} />) },
              ...(!isUser ? [{ key: "rev", label: "", render: (r: (typeof d.transactions)[number]) => (r.reversedById ? <StatusBadge status="reversed" /> : r.reversalOfId ? <span className="text-xs text-muted">Reversal</span> : isAdmin ? <ReversalButton entryId={r.id} /> : null) }] : []),
            ]}
          />
          {!isUser && d.payments.length > 0 && (
            <Card title="Payment records">
              <DataTable
                basePath={`${base}/agreements/${id}`}
                rows={d.payments}
                rowKey={(r) => r.id}
                columns={[
                  { key: "code", label: "Payment" },
                  { key: "paymentDate", label: "Date", render: (r) => <DateText value={r.paymentDate} /> },
                  { key: "utr", label: "UTR" },
                  { key: "cashAmount", label: "Cash", numeric: true, render: (r) => <Money value={r.cashAmount} currency={cur} /> },
                  { key: "tdsAmount", label: "TDS", numeric: true, render: (r) => <Money value={r.tdsAmount} currency={cur} /> },
                  { key: "status", label: "Status", render: (r) => <StatusBadge status={r.status} /> },
                ]}
              />
            </Card>
          )}
        </div>
      )}

      {tab === "rates" && (
        <DataTable
          caption="Dated rate history"
          basePath={`${base}/agreements/${id}`}
          rows={d.rates}
          rowKey={(r) => r.id}
          columns={[
            { key: "effectiveFrom", label: "Effective from", render: (r) => <DateText value={r.effectiveFrom} /> },
            { key: "annualRate", label: "Annual rate", numeric: true, render: (r) => <Rate value={r.annualRate} /> },
            { key: "benchmark", label: "Benchmark", render: (r) => r.benchmark ? `${r.benchmark} ${r.benchmarkRate ? `${(Number(r.benchmarkRate) * 100).toFixed(2)}%` : ""}` : "—" },
            { key: "spread", label: "Spread", numeric: true, render: (r) => <Rate value={r.spread} /> },
            { key: "source", label: "Source" },
            { key: "reason", label: "Version / reason" },
          ]}
        />
      )}

      {tab === "versions" && (
        <DataTable
          caption="Agreement versions"
          basePath={`${base}/agreements/${id}`}
          rows={d.versions}
          rowKey={(r) => r.id}
          columns={[
            { key: "versionNo", label: "Version", render: (r) => `v${r.versionNo}` },
            { key: "changeKind", label: "Change", render: (r) => humanize(r.changeKind) },
            { key: "effectiveFrom", label: "Effective from", render: (r) => <DateText value={r.effectiveFrom} /> },
            { key: "status", label: "Status", render: (r) => <StatusBadge status={r.status} /> },
            { key: "changeReason", label: "Reason" },
            { key: "ruleVersion", label: "Engine rule" },
            { key: "approvedAt", label: "Approved", render: (r) => (r.approvedAt ? formatDateTime(r.approvedAt) : "—") },
          ]}
        />
      )}

      {tab === "documents" && (
        <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
          <DocumentTable docs={d.documents.map((doc) => ({ d: doc, investorName: null, agreementCode: a.code, uploadedBy: null, sizeBytes: 0, filename: "" }))} showInvestor={false} />
          {can(actor, "documents.upload") && (
            <UploadDocument agreementId={id} allowInternal={!isUser} categories={Object.entries(DOC_CATEGORIES).filter(([k]) => (isUser ? ["identification", "corporate_record", "bank_proof", "withholding_certificate", "other"].includes(k) : k !== "acceptance_evidence")).map(([value, label]) => ({ value, label }))} defaultCategory={isUser ? "other" : "signed_agreement"} />
          )}
        </div>
      )}

      {tab === "actions" && !isUser && <AgreementActions actor={actor} d={d} base={base} />}
    </>
  );
}

function ReversalButton({ entryId }: { entryId: string }) {
  return (
    <details className="text-xs">
      <summary className="cursor-pointer text-muted hover:text-fg">Reverse…</summary>
      <div className="mt-2 w-64">
        <ActionForm action={reversalAction} submitLabel="Request reversal" guardUnsaved={false} submitClassName="btn-danger">
          <input type="hidden" name="entryId" value={entryId} />
          <Field label="Reason" name="reason" required />
        </ActionForm>
      </div>
    </details>
  );
}

function AgreementActions({ actor, d, base }: { actor: Actor; d: Awaited<ReturnType<typeof getAgreement>>; base: string }) {
  const a = d.agreement;
  const cur = a.currency;
  const isAdmin = actor.role === "admin";
  const live = LIVE_STATUSES.includes(a.status as AgreementStatus);
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {a.status === "draft" && isAdmin && (
        <Card title="Submit draft for approval">
          <ActionForm action={submitAgreementAction} submitLabel="Submit" guardUnsaved={false}>
            <input type="hidden" name="agreementId" value={a.id} />
            <Field label="Note to checker" name="reason" required defaultValue="New agreement" />
          </ActionForm>
        </Card>
      )}
      {a.status === "pending_acceptance" && isAdmin && (
        <Card title="Record offline signature" subtitle="Upload the signed copy under Documents first">
          <ActionForm action={markSignedAction} submitLabel="Mark signed" guardUnsaved={false}>
            <input type="hidden" name="agreementId" value={a.id} />
            <Field label="Evidence" name="reason" required defaultValue="Signed copy received and uploaded" />
          </ActionForm>
        </Card>
      )}
      {(a.status === "funding_pending" || live) && isAdmin && (
        <Card id="record-receipt" title="Record capital receipt" subtitle="Posted only after checker verification against bank evidence">
          <ActionForm action={disbursementAction} submitLabel="Record receipt" review resetOnSuccess>
            <input type="hidden" name="agreementId" value={a.id} />
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Tranche reference" name="trancheRef" required defaultValue={`T${d.disbursements.length + 1}`} />
              <Field label={`Gross amount (${cur})`} name="grossAmount" required inputMode="decimal" defaultValue={d.disbursements.length ? "" : a.facilityAmount} />
              <Field label="Value date" name="valueDate" type="date" required defaultValue={a.startDate ?? today()} max={today()} />
              <Field label="Bank reference / UTR" name="bankReference" required />
            </div>
            <Checkbox label="Additional disbursement beyond the approved facility" name="additional" />
            <Field label="Note" name="reason" defaultValue="Capital receipt" />
          </ActionForm>
        </Card>
      )}
      {live && (can(actor, "payments.record") || can(actor, "payments.submit")) && (
        <Card title="Record repayment" subtitle={isAdmin ? "Maker step — another admin verifies and posts" : "Submitted to an administrator for verification"} className="lg:col-span-2">
          <PaymentForm agreementId={a.id} currency={cur} action={recordPaymentAction} preview={paymentPreviewAction} today={today()} />
        </Card>
      )}
      {live && isAdmin && (
        <>
          <Card title="Waiver" subtitle="Requires approval">
            <ActionForm action={waiverAction} submitLabel="Request waiver" review resetOnSuccess>
              <input type="hidden" name="agreementId" value={a.id} />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <SelectField label="Component" name="component" required defaultValue="interest" options={[{ value: "interest", label: `Interest (payable ${formatMoney(d.balances.interestPayable, cur)})` }, { value: "penalty", label: `Default interest (${formatMoney(d.balances.penaltyPayable, cur)})` }, { value: "fees", label: `Fees (${formatMoney(d.balances.feesPayable, cur)})` }]} />
                <Field label="Amount" name="amount" required inputMode="decimal" />
                <Field label="Effective date" name="effectiveDate" type="date" required defaultValue={today()} />
              </div>
              <Field label="Reason" name="reason" required />
            </ActionForm>
          </Card>
          <Card title="Capitalise interest" subtitle="Ad-hoc capitalisation requires approval">
            <ActionForm action={capitalisationAction} submitLabel="Request capitalisation" review resetOnSuccess>
              <input type="hidden" name="agreementId" value={a.id} />
              <Field label={`Amount (max ${formatMoney(d.balances.interestPayable, cur)})`} name="amount" required inputMode="decimal" />
              <Field label="Effective date" name="effectiveDate" type="date" required defaultValue={today()} />
              <Field label="Reason" name="reason" required />
            </ActionForm>
          </Card>
          <Card title="Ledger adjustment" subtitle="Balanced lines; requires two checkers by default">
            <ActionForm action={adjustmentAction} submitLabel="Request adjustment" review resetOnSuccess>
              <input type="hidden" name="agreementId" value={a.id} />
              <Field label="Effective date" name="effectiveDate" type="date" required defaultValue={today()} />
              <TextArea label="Lines" name="lines" required rows={3} hint="One per line: account code, debit, credit, memo — e.g. 5000, 150.00, 0, correction / 2100, 0, 150.00, correction" />
              <Field label="Reason" name="reason" required />
            </ActionForm>
          </Card>
          <Card title="Final settlement" subtitle="Preview dues, then request closure">
            <p className="mb-3 text-sm text-muted">
              Total currently payable: <Money value={d.balances.totalPayable} currency={cur} className="font-semibold text-fg" />. Post the final repayment (or approved waivers) first; settlement closes the agreement and issues the final statement.
            </p>
            <ActionForm action={settlementAction} submitLabel="Request settlement" guardUnsaved={false}>
              <input type="hidden" name="agreementId" value={a.id} />
              <Field label="Note" name="reason" required defaultValue="Final settlement" />
            </ActionForm>
          </Card>
        </>
      )}
      {["draft", "pending_acceptance", "signed", "funding_pending"].includes(a.status) && isAdmin && (
        <Card title="Cancel agreement">
          <ActionForm action={cancelAgreementAction} submitLabel="Cancel agreement" submitClassName="btn-danger" guardUnsaved={false}>
            <input type="hidden" name="agreementId" value={a.id} />
            <Field label="Reason" name="reason" required />
          </ActionForm>
        </Card>
      )}
      {!isAdmin && !live && a.status !== "draft" && <EmptyState title="No actions available" body="Coordinators can draft agreements and submit repayments on live agreements." />}
      <p className="text-xs text-subtle lg:col-span-2">
        All actions are recorded in the audit trail. <Link className="text-cyan" href={`${base === "/admin" ? "/admin/approvals" : "/coordinator/overview"}`}>View approval queue</Link>
      </p>
    </div>
  );
}
