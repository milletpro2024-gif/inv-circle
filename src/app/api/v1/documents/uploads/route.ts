import { api, body } from "@/server/api";
import { requestUpload } from "@/server/documents";

export const runtime = "nodejs";

/** POST /api/v1/documents/uploads — authorise an upload and return a short-lived signed URL. */
export const POST = api(async ({ db, actor, req }) => {
  const b = await body<Record<string, unknown>>(req);
  return db.transaction((tx) =>
    requestUpload(tx, actor, {
      documentId: (b.documentId as string) || null,
      investorId: (b.investorId as string) || null,
      agreementId: (b.agreementId as string) || null,
      category: String(b.category ?? "other"),
      title: String(b.title ?? ""),
      visibility: b.visibility === "internal" ? "internal" : "investor",
      filename: String(b.filename ?? ""),
      mimeType: String(b.mimeType ?? ""),
      sizeBytes: Number(b.sizeBytes ?? 0),
      expiresOn: (b.expiresOn as string) || null,
    }),
  );
}, { permission: ["documents.upload"], rate: 60 });
