import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/db/client";
import { cronAuthorized } from "@/server/api";
import { runDispatchJob } from "@/server/jobs";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

/** Fan out outbox events and deliver queued notifications with retry/backoff. */
export async function GET(req: NextRequest) {
  if (!cronAuthorized(req)) return NextResponse.json({ error: "unauthorised" }, { status: 401 });
  const res = await runDispatchJob(await getDb());
  return NextResponse.json(res);
}
