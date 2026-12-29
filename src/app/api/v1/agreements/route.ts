import { api, body, query } from "@/server/api";
import { createAgreement, listAgreements } from "@/server/agreements";

export const runtime = "nodejs";

/** GET /api/v1/agreements?q&status&entityId&currency&page */
export const GET = api(async ({ db, actor, req }) => {
  const q = query(req);
  return listAgreements(db, actor, { q: q.q, status: q.status, entityId: q.entityId, currency: q.currency, investorId: q.investorId, page: Number(q.page ?? 1), pageSize: Math.min(Number(q.pageSize ?? 25), 100) });
}, { permission: ["agreements.view"] });

/** POST /api/v1/agreements — { investorId, entityId, purpose?, terms } (decimal strings for amounts and rates). */
export const POST = api(async ({ db, actor, req }) => {
  const b = await body<{ investorId: string; entityId: string; purpose?: string; terms: unknown }>(req);
  return db.transaction((tx) => createAgreement(tx, actor, { ...b, submit: true }));
}, { permission: ["agreements.view"], rate: 30 });
