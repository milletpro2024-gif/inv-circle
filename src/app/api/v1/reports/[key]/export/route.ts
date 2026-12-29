import { api, fileResponse, query } from "@/server/api";
import { runReport } from "@/server/reports";
import { toCsv, toPdf, toXlsx } from "@/server/exporters";
import { audit } from "@/server/audit";

export const runtime = "nodejs";

/** GET /api/v1/reports/:key/export?format=csv|xlsx|pdf&… — exports respect the caller's row-level scope. */
export const GET = api<{ key: string }>(async ({ db, actor, req }, { key }) => {
  const q = query(req);
  const res = await runReport(db, actor, key, { from: q.from, to: q.to, asOf: q.asOf, entityId: q.entityId, investorId: q.investorId, agreementId: q.agreementId, status: q.status, currency: q.currency, coordinatorId: q.coordinatorId, days: q.days ? Number(q.days) : undefined });
  const fmt = (q.format || "csv").toLowerCase();
  await audit(db, actor, { action: "report.exported", targetType: "report", targetId: key, changes: { format: fmt, params: q } });
  const rows = res.totals ? [...res.rows, res.totals] : res.rows;
  const name = `${key}-${new Date().toISOString().slice(0, 10)}`;
  if (fmt === "xlsx") return fileResponse(toXlsx(res.title, res.columns, rows, res.meta), `${name}.xlsx`, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  if (fmt === "pdf") return fileResponse(toPdf({ title: res.title, subtitle: res.description, meta: res.meta, columns: res.columns, rows }), `${name}.pdf`, "application/pdf");
  return fileResponse(toCsv(res.columns, rows, res.meta), `${name}.csv`, "text/csv; charset=utf-8");
}, { permission: ["reports.view"], rate: 60 });
