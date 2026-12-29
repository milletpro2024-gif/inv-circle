import { api, query } from "@/server/api";
import { assertAgreementAccess } from "@/server/rbac";
import { buildStatement, defaultPeriod } from "@/server/statements";

export const runtime = "nodejs";

/** GET /api/v1/agreements/:id/statement?from&to — reconciled statement (JSON). */
export const GET = api<{ id: string }>(async ({ db, actor, req }, { id }) => {
  const a = await assertAgreementAccess(db, actor, id);
  const q = query(req);
  const p = defaultPeriod("all");
  return buildStatement(db, actor, { investorId: a.investorId, agreementId: id, from: q.from || p.from, to: q.to || p.to });
}, { permission: ["statements.view"] });
