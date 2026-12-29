import { api } from "@/server/api";
import { getInvestor } from "@/server/investors";

export const runtime = "nodejs";

export const GET = api<{ id: string }>(async ({ db, actor }, { id }) => getInvestor(db, actor, id), { permission: ["investors.view"] });
