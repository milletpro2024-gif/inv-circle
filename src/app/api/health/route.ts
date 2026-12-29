import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { getDb, databaseMode } from "@/db/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

export async function GET() {
  const started = Date.now();
  const mode = databaseMode();
  const version = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? "local";
  try {
    const db = await getDb();
    await db.execute(sql`select 1`);
    return NextResponse.json({ status: "ok", db: mode, latencyMs: Date.now() - started, version }, { headers: noStore });
  } catch (e) {
    // Report only the error class/code (never the message, which can contain hosts or credentials).
    const err = e as { code?: string; name?: string; cause?: { code?: string } };
    const reason = err.code ?? err.cause?.code ?? err.name ?? "unknown";
    console.error("[health] database check failed", e);
    return NextResponse.json({ status: "degraded", db: "unreachable", mode, reason, version }, { status: 503, headers: noStore });
  }
}
