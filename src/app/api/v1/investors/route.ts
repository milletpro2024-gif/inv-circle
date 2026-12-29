import { api, body, query } from "@/server/api";
import { createInvestor, listInvestors } from "@/server/investors";

export const runtime = "nodejs";

/** GET /api/v1/investors?q&status&page — scoped list. */
export const GET = api(async ({ db, actor, req }) => {
  const q = query(req);
  return listInvestors(db, actor, { q: q.q, status: q.status, page: Number(q.page ?? 1), pageSize: Math.min(Number(q.pageSize ?? 25), 100) });
}, { permission: ["investors.view"] });

/** POST /api/v1/investors — admin creates (active); coordinator drafts (pending approval). */
export const POST = api(async ({ db, actor, req }) => {
  const b = await body(req);
  return db.transaction((tx) => createInvestor(tx, actor, b as never));
}, { permission: ["investors.view"], rate: 30 });
