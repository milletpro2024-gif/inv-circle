import { api, body, query } from "@/server/api";
import { listPayments, recordPayment } from "@/server/payments";

export const runtime = "nodejs";

export const GET = api(async ({ db, actor, req }) => {
  const q = query(req);
  return listPayments(db, actor, { status: q.status, agreementId: q.agreementId, limit: Math.min(Number(q.limit ?? 100), 500) });
}, {});

/** POST /api/v1/payments — record an actual payment (maker step); posting happens on checker approval. */
export const POST = api(async ({ db, actor, req }) => {
  const b = await body(req);
  return db.transaction((tx) => recordPayment(tx, actor, b as never));
}, { permission: ["payments.record", "payments.submit"], rate: 60 });
