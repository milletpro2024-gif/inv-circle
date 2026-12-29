import { api, fileResponse, query } from "@/server/api";
import { buildStatement, defaultPeriod, statementPreamble, statementRows, STATEMENT_COLUMNS } from "@/server/statements";
import { toCsv, toPdf, toXlsx } from "@/server/exporters";
import { audit } from "@/server/audit";
import { formatMoney } from "@/domain/money";
import { formatDate } from "@/domain/dates";

export const runtime = "nodejs";

/** GET /api/v1/statements/export?investorId&agreementId&from&to&format=csv|xlsx|pdf — same row-level scope as the screens. */
export const GET = api(async ({ db, actor, req }) => {
  const q = query(req);
  const investorId = actor.role === "user" ? q.investorId || actor.memberships[0]?.investorId : q.investorId;
  const period = defaultPeriod("all");
  const st = await buildStatement(db, actor, { investorId, agreementId: q.agreementId || null, from: q.from || period.from, to: q.to || period.to, currency: q.currency || undefined });
  const fmt = (q.format || "pdf").toLowerCase();
  await audit(db, actor, { action: "statement.exported", targetType: "statement", targetId: st.agreement?.id ?? st.investor.id, investorId: st.investor.id, changes: { format: fmt, from: st.from, to: st.to } });
  const name = `statement-${st.investor.code}${st.agreement ? `-${st.agreement.code}` : ""}-${st.from}-to-${st.to}`;
  const pre = statementPreamble(st);
  if (fmt === "csv") return fileResponse(toCsv(STATEMENT_COLUMNS, statementRows(st), pre), `${name}.csv`, "text/csv; charset=utf-8");
  if (fmt === "xlsx") return fileResponse(toXlsx("Statement", STATEMENT_COLUMNS, statementRows(st), pre), `${name}.xlsx`, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  const c = st.currency;
  const pdf = toPdf({
    title: `Statement of account — ${st.investor.legalName}`,
    subtitle: `${st.agreement ? `Agreement ${st.agreement.code}` : "Consolidated"} · ${formatDate(st.from)} to ${formatDate(st.to)} · ${c}`,
    meta: pre.slice(1),
    columns: STATEMENT_COLUMNS,
    rows: statementRows(st, true),
    summary: [
      ["Opening balance", formatMoney(st.opening.total, c)],
      ["Capital received", formatMoney(st.totals.capitalReceived, c)],
      ["Interest accrued", formatMoney(st.totals.interestAccrued, c)],
      ["Principal repaid", formatMoney(st.totals.principalRepaid, c)],
      ["Interest paid (gross)", formatMoney(st.totals.interestPaid, c)],
      ["Cash paid", formatMoney(st.totals.cashPaid, c)],
      ["Tax withheld", formatMoney(st.totals.taxWithheld, c)],
      ["Closing balance", formatMoney(st.closing.total, c)],
    ],
    footer: `Investors Circle · ${st.reconciled ? "Reconciled to posted ledger" : "RECONCILIATION MISMATCH"} · Generated ${new Date(st.generatedAt).toISOString()}`,
  });
  return fileResponse(pdf, `${name}.pdf`, "application/pdf");
}, { permission: ["statements.view"], rate: 60 });
