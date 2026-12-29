import { NextResponse, type NextRequest } from "next/server";

/**
 * Edge proxy: assigns a request ID, applies a restrictive Content Security
 * Policy and blocks cross-site state-changing API calls early. Authorisation is
 * always re-checked inside every route handler, page and server action.
 */
export function proxy(req: NextRequest) {
  const requestId = req.headers.get("x-request-id") ?? crypto.randomUUID();
  const headers = new Headers(req.headers);
  headers.set("x-request-id", requestId);
  if (req.nextUrl.pathname.startsWith("/api/v1") && !["GET", "HEAD", "OPTIONS"].includes(req.method) && !req.headers.get("authorization")) {
    const origin = req.headers.get("origin");
    if (origin && new URL(origin).host !== req.headers.get("host")) {
      return NextResponse.json({ error: { code: "forbidden", message: "Cross-origin request blocked." }, requestId }, { status: 403 });
    }
  }
  const res = NextResponse.next({ request: { headers } });
  const dev = process.env.NODE_ENV !== "production";
  const s3 = process.env.S3_ENDPOINT ? ` ${new URL(process.env.S3_ENDPOINT).origin}` : process.env.STORAGE_DRIVER === "s3" ? " https://*.amazonaws.com https://*.r2.cloudflarestorage.com" : "";
  res.headers.set(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      `connect-src 'self'${s3}${dev ? " ws: http://localhost:*" : ""}`,
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
    ].join("; "),
  );
  res.headers.set("x-request-id", requestId);
  return res;
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
