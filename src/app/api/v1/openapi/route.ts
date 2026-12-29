import { NextResponse } from "next/server";
import { OPENAPI } from "@/server/openapi";

export const runtime = "nodejs";

export function GET() {
  return NextResponse.json(OPENAPI);
}
