import { NextResponse, type NextRequest } from "next/server";
import { localWrite, storage, verifyLocalToken } from "@/server/storage";
import { MAX_UPLOAD_BYTES } from "@/server/documents";

export const runtime = "nodejs";

/** Development storage endpoint (STORAGE_DRIVER=local). Access is granted only by HMAC-signed, expiring tokens. */
export async function PUT(req: NextRequest) {
  if (process.env.STORAGE_DRIVER === "s3") return NextResponse.json({ error: "Not available" }, { status: 404 });
  const t = verifyLocalToken(req.nextUrl.searchParams.get("t") ?? "");
  if (!t || t.op !== "put") return NextResponse.json({ error: "Upload link invalid or expired" }, { status: 403 });
  const buf = Buffer.from(await req.arrayBuffer());
  if (buf.length > MAX_UPLOAD_BYTES || (t.s && buf.length !== t.s)) return NextResponse.json({ error: "Size mismatch" }, { status: 413 });
  await localWrite(t.k, buf);
  return new NextResponse(null, { status: 200 });
}

export async function GET(req: NextRequest) {
  if (process.env.STORAGE_DRIVER === "s3") return NextResponse.json({ error: "Not available" }, { status: 404 });
  const t = verifyLocalToken(req.nextUrl.searchParams.get("t") ?? "");
  if (!t || t.op !== "get") return NextResponse.json({ error: "Download link invalid or expired" }, { status: 403 });
  const buf = await storage().read(t.k);
  return new NextResponse(new Uint8Array(buf), {
    headers: { "Content-Type": t.m, "Content-Disposition": `attachment; filename="${(t.f ?? "document").replace(/[^\w.\- ()]/g, "_")}"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
  });
}
