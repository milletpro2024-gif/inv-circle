import { api, body } from "@/server/api";
import { assignCoordinator } from "@/server/investors";

export const runtime = "nodejs";

/** POST /api/v1/assignments — { investorId, coordinatorId, role, effectiveFrom, effectiveTo?, reason } */
export const POST = api(async ({ db, actor, req }) => {
  const b = await body(req);
  return db.transaction((tx) => assignCoordinator(tx, actor, b as never));
}, { permission: ["assignments.manage"], rate: 60 });
