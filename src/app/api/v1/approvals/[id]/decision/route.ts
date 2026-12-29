import { z } from "zod";
import { api, body } from "@/server/api";
import { decideApproval } from "@/server/approvals";

export const runtime = "nodejs";

const schema = z.object({ decision: z.enum(["approve", "reject"]), comment: z.string().max(2000).default("") });

/** POST /api/v1/approvals/:id/decision — checker decision; posting is atomic with the final approval. */
export const POST = api<{ id: string }>(async ({ db, actor, req }, { id }) => {
  const b = schema.parse(await body(req));
  return decideApproval(db, actor, id, b.decision, b.comment);
}, { permission: ["approvals.decide"], rate: 60 });
