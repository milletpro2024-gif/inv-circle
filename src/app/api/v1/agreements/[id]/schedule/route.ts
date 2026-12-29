import { api } from "@/server/api";
import { assertAgreementAccess } from "@/server/rbac";
import { currentInstalments } from "@/server/agreements";

export const runtime = "nodejs";

/** GET — current schedule (projected obligations with paid amounts). */
export const GET = api<{ id: string }>(async ({ db, actor }, { id }) => {
  await assertAgreementAccess(db, actor, id);
  return currentInstalments(db, id);
}, { permission: ["agreements.view"] });
