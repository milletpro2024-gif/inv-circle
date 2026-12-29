import { NextResponse } from "next/server";
import { api } from "@/server/api";
import { downloadUrl } from "@/server/documents";

export const runtime = "nodejs";

/** GET — access-checked, logged redirect to a 5-minute signed URL. */
export const GET = api<{ id: string }>(async ({ db, actor, req }, { id }) => {
  const v = req.nextUrl.searchParams.get("version");
  const url = await downloadUrl(db, actor, id, v ? Number(v) : undefined);
  return NextResponse.redirect(new URL(url, req.nextUrl.origin), { status: 302, headers: { "Cache-Control": "no-store" } });
}, { permission: ["documents.view"] });
