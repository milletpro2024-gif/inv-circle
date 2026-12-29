import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/db/client";
import { cronAuthorized } from "@/server/api";
import { runDailyJob } from "@/server/jobs";
import { today } from "@/domain/dates";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

/**
 * Scheduled daily processing (Vercel Cron). Idempotent and resumable: a partial
 * run resumes from its cursor on the next invocation, missed days are caught up
 * because accruals are cumulative from each agreement's last accrual date.
 */
export async function GET(req: NextRequest) {
  if (!cronAuthorized(req)) return NextResponse.json({ error: "unauthorised" }, { status: 401 });
  const db = await getDb();
  const date = req.nextUrl.searchParams.get("date") ?? today();
  const res = await runDailyJob(db, date, { triggeredBy: "schedule", budgetMs: 50_000 });
  return NextResponse.json(res, { status: "error" in res && res.error ? 500 : 200 });
}
