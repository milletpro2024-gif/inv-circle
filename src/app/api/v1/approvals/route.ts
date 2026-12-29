import { api, query } from "@/server/api";
import { listApprovals } from "@/server/approvals";

export const runtime = "nodejs";

export const GET = api(async ({ db, actor, req }) => listApprovals(db, actor, { status: query(req).status }), { permission: ["approvals.view", "approvals.decide"] });
