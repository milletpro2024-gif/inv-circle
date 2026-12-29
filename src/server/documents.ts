/**
 * Document vault: authenticated direct uploads to private storage, type/size
 * limits, content sniffing, malware screening, versioning, expiry, internal vs
 * investor visibility, short-lived download grants and an access log.
 */
import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import type { Executor } from "@/db/client";
import { documentAccessLogs, documentVersions, documents, fundingAgreements, investors, users } from "@/db/schema";
import { isBizDate } from "@/domain/dates";
import { audit } from "./audit";
import { sha256 } from "./crypto";
import { forbidden, invalid, invalidState, notFound } from "./errors";
import { emit } from "./notifications";
import { type Actor, assertAgreementAccess, assertInvestorAccess, can, investorScope, membershipFor, requirePermission } from "./rbac";
import { storage } from "./storage";

export const DOC_CATEGORIES: Record<string, string> = {
  signed_agreement: "Signed agreement",
  amendment: "Amendment",
  identification: "Identification / KYC",
  corporate_record: "Corporate record",
  bank_proof: "Bank proof",
  receipt: "Payment receipt",
  collateral: "Collateral",
  statement: "Statement",
  interest_certificate: "Interest certificate",
  withholding_certificate: "Withholding (TDS) certificate",
  settlement: "Settlement",
  acceptance_evidence: "Acceptance evidence",
  internal_memo: "Internal memo",
  other: "Other",
};
const USER_UPLOAD_CATEGORIES = ["identification", "corporate_record", "bank_proof", "withholding_certificate", "other"];

export const ALLOWED_TYPES: Record<string, { ext: string[]; magic: (b: Buffer) => boolean }> = {
  "application/pdf": { ext: ["pdf"], magic: (b) => b.subarray(0, 5).toString("latin1") === "%PDF-" },
  "image/png": { ext: ["png"], magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  "image/jpeg": { ext: ["jpg", "jpeg"], magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "text/csv": { ext: ["csv"], magic: (b) => !b.subarray(0, 2048).includes(0) },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": { ext: ["xlsx"], magic: (b) => b[0] === 0x50 && b[1] === 0x4b },
};
export const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB || 10) * 1024 * 1024;

const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

/** Malware screening hook: ClamAV REST endpoint when configured, plus built-in signature checks. */
export async function scanForMalware(buf: Buffer, filename: string): Promise<"clean" | "infected"> {
  if (buf.includes(Buffer.from(EICAR))) return "infected";
  const head = buf.subarray(0, 4096).toString("latin1");
  if (/^MZ/.test(head) || /<script[\s>]/i.test(head) || /\/JavaScript|\/JS\s*\(|\/Launch/.test(head)) return "infected";
  if (process.env.MALWARE_SCAN_URL) {
    const res = await fetch(process.env.MALWARE_SCAN_URL, { method: "POST", headers: { "Content-Type": "application/octet-stream", "X-Filename": encodeURIComponent(filename) }, body: new Uint8Array(buf) });
    if (!res.ok) throw new Error(`Malware scanner unavailable (${res.status})`);
    const j = (await res.json()) as { infected?: boolean };
    return j.infected ? "infected" : "clean";
  }
  return "clean";
}

export interface UploadRequest {
  documentId?: string | null;
  investorId?: string | null;
  agreementId?: string | null;
  category: string;
  title: string;
  visibility?: "investor" | "internal";
  filename: string;
  mimeType: string;
  sizeBytes: number;
  expiresOn?: string | null;
}

async function assertUploadAllowed(db: Executor, actor: Actor, investorId: string | null, visibility: "investor" | "internal", category: string) {
  requirePermission(actor, "documents.upload");
  if (!investorId) {
    if (actor.role !== "admin") throw forbidden("Only admins can upload documents not linked to an investor.");
    return;
  }
  await assertInvestorAccess(db, actor, investorId);
  if (actor.role === "user") {
    const m = membershipFor(actor, investorId);
    if (!m?.canUpload) throw forbidden("Your membership does not permit uploads.");
    if (visibility !== "investor") throw forbidden();
    if (!USER_UPLOAD_CATEGORIES.includes(category)) throw forbidden("You cannot upload this document type.");
  }
  if (visibility === "internal" && !can(actor, "documents.internal")) throw forbidden();
}

export async function requestUpload(db: Executor, actor: Actor, input: UploadRequest) {
  if (!DOC_CATEGORIES[input.category]) throw invalid("Unknown document category.");
  const type = ALLOWED_TYPES[input.mimeType];
  if (!type) throw invalid("File type not allowed. Upload PDF, PNG, JPEG, CSV or XLSX.");
  const ext = input.filename.split(".").pop()?.toLowerCase() ?? "";
  if (!type.ext.includes(ext)) throw invalid("File extension does not match its type.");
  if (input.sizeBytes <= 0 || input.sizeBytes > MAX_UPLOAD_BYTES) throw invalid(`Files must be between 1 byte and ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`);
  if (input.expiresOn && !isBizDate(input.expiresOn)) throw invalid("Invalid expiry date.");
  const filename = input.filename.replace(/[^\w.\- ()]/g, "_").slice(0, 150);
  let doc: typeof documents.$inferSelect;
  if (input.documentId) {
    [doc] = await db.select().from(documents).where(eq(documents.id, input.documentId));
    if (!doc) throw notFound("Document");
    await assertUploadAllowed(db, actor, doc.investorId, doc.visibility as "investor", doc.category);
    if (actor.role === "user" && doc.createdBy !== actor.userId) throw forbidden("You can only add versions to documents you uploaded.");
  } else {
    let investorId = input.investorId ?? null;
    if (input.agreementId) {
      const a = await assertAgreementAccess(db, actor, input.agreementId);
      investorId = a.investorId;
    }
    const visibility = actor.role === "user" ? "investor" : input.visibility ?? "investor";
    await assertUploadAllowed(db, actor, investorId, visibility, input.category);
    [doc] = await db
      .insert(documents)
      .values({ investorId, agreementId: input.agreementId ?? null, category: input.category, title: input.title.trim().slice(0, 200) || filename, visibility, expiresOn: input.expiresOn ?? null, createdBy: actor.userId })
      .returning();
  }
  const [{ n }] = await db.select({ n: sql<number>`coalesce(max(version_no),0)::int` }).from(documentVersions).where(eq(documentVersions.documentId, doc.id));
  const versionNo = n + 1;
  const key = `documents/${doc.investorId ?? "org"}/${doc.id}/v${versionNo}-${sha256(filename + Date.now()).slice(0, 12)}.${ext}`;
  const [ver] = await db
    .insert(documentVersions)
    .values({ documentId: doc.id, versionNo, storageKey: key, filename, mimeType: input.mimeType, sizeBytes: input.sizeBytes, uploadedBy: actor.userId })
    .returning();
  const upload = await storage().presignUpload(key, input.mimeType, input.sizeBytes);
  return { documentId: doc.id, versionId: ver.id, upload };
}

export async function finalizeUpload(db: Executor, actor: Actor, versionId: string) {
  const [ver] = await db.select().from(documentVersions).where(eq(documentVersions.id, versionId));
  if (!ver) throw notFound("Upload");
  if (ver.uploadedBy !== actor.userId) throw forbidden();
  if (ver.status !== "pending") throw invalidState("This upload was already processed.");
  const [doc] = await db.select().from(documents).where(eq(documents.id, ver.documentId));
  let buf: Buffer;
  try {
    buf = await storage().read(ver.storageKey);
  } catch {
    throw invalid("The file has not been uploaded yet.");
  }
  if (buf.length !== ver.sizeBytes || buf.length > MAX_UPLOAD_BYTES) {
    await db.update(documentVersions).set({ status: "rejected", scanStatus: "failed" }).where(eq(documentVersions.id, ver.id));
    throw invalid("Uploaded size does not match the declared size.");
  }
  if (!ALLOWED_TYPES[ver.mimeType]?.magic(buf)) {
    await db.update(documentVersions).set({ status: "rejected", scanStatus: "failed" }).where(eq(documentVersions.id, ver.id));
    throw invalid("File content does not match its declared type.");
  }
  const scan = await scanForMalware(buf, ver.filename);
  const checksum = sha256(buf);
  if (scan === "infected") {
    await db.update(documentVersions).set({ status: "rejected", scanStatus: "infected", sha256: checksum }).where(eq(documentVersions.id, ver.id));
    await db.update(documents).set({ status: doc.currentVersionNo ? doc.status : "quarantined" }).where(eq(documents.id, doc.id));
    await audit(db, actor, { action: "document.quarantined", targetType: "document", targetId: doc.id, investorId: doc.investorId, changes: { versionNo: ver.versionNo } });
    throw invalid("The file failed malware screening and was quarantined.");
  }
  await db.update(documentVersions).set({ status: "active", scanStatus: "clean", sha256: checksum }).where(eq(documentVersions.id, ver.id));
  await db
    .update(documents)
    .set({ status: "active", currentVersionNo: ver.versionNo, signedChecksum: doc.category === "signed_agreement" ? checksum : doc.signedChecksum, updatedAt: new Date() })
    .where(eq(documents.id, doc.id));
  await db.insert(documentAccessLogs).values({ documentId: doc.id, versionId: ver.id, userId: actor.userId, action: "upload", ip: actor.ip ?? null });
  await audit(db, actor, { action: "document.uploaded", targetType: "document", targetId: doc.id, investorId: doc.investorId, changes: { versionNo: ver.versionNo, sha256: checksum, category: doc.category, visibility: doc.visibility } });
  if (doc.investorId && doc.visibility === "investor") {
    await emit(db, "document.added", `${doc.id}:v${ver.versionNo}`, {
      investorId: doc.investorId,
      audience: actor.role === "user" ? ["coordinators"] : ["investor", "coordinators"],
      excludeUserId: actor.userId,
      title: `Document ${ver.versionNo > 1 ? "updated" : "added"}: ${doc.title}`,
      body: `${DOC_CATEGORIES[doc.category]} "${doc.title}" (v${ver.versionNo}) is available.`,
      links: { investor: "/portal/documents", coordinators: `/coordinator/documents` },
    });
  }
  return { documentId: doc.id, versionNo: ver.versionNo, sha256: checksum };
}

export async function listDocuments(db: Executor, actor: Actor, f: { investorId?: string; agreementId?: string; q?: string; category?: string; visibility?: string; limit?: number } = {}) {
  requirePermission(actor, "documents.view");
  const scope = await investorScope(db, actor);
  const conds = [eq(documents.status, "active")];
  if (scope !== "all") {
    if (actor.role === "admin" && !actor.allEntities) conds.push(scope.length ? or(inArray(documents.investorId, scope), isNull(documents.investorId))! : isNull(documents.investorId));
    else conds.push(scope.length ? inArray(documents.investorId, scope) : sql`false`);
  }
  if (actor.role === "user") conds.push(eq(documents.visibility, "investor"));
  if (f.investorId) conds.push(eq(documents.investorId, f.investorId));
  if (f.agreementId) conds.push(eq(documents.agreementId, f.agreementId));
  if (f.category) conds.push(eq(documents.category, f.category));
  if (f.visibility && actor.role !== "user") conds.push(eq(documents.visibility, f.visibility));
  if (f.q) conds.push(ilike(documents.title, `%${f.q}%`));
  return db
    .select({
      d: documents,
      investorName: investors.legalName,
      agreementCode: fundingAgreements.code,
      uploadedBy: users.name,
      sizeBytes: sql<number>`(select v.size_bytes from document_versions v where v.document_id = "documents"."id" and v.version_no = "documents"."current_version_no")`,
      filename: sql<string>`(select v.filename from document_versions v where v.document_id = "documents"."id" and v.version_no = "documents"."current_version_no")`,
    })
    .from(documents)
    .leftJoin(investors, eq(investors.id, documents.investorId))
    .leftJoin(fundingAgreements, eq(fundingAgreements.id, documents.agreementId))
    .leftJoin(users, eq(users.id, documents.createdBy))
    .where(and(...conds))
    .orderBy(desc(documents.updatedAt))
    .limit(f.limit ?? 200);
}

export async function documentDetail(db: Executor, actor: Actor, documentId: string) {
  const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
  if (!doc) throw notFound("Document");
  if (doc.investorId) await assertInvestorAccess(db, actor, doc.investorId);
  else if (actor.role !== "admin") throw notFound("Document");
  if (actor.role === "user" && doc.visibility !== "investor") throw notFound("Document");
  const versions = await db.select().from(documentVersions).where(eq(documentVersions.documentId, documentId)).orderBy(desc(documentVersions.versionNo));
  const access = actor.role === "user" ? [] : await db.select({ l: documentAccessLogs, name: users.name }).from(documentAccessLogs).innerJoin(users, eq(users.id, documentAccessLogs.userId)).where(eq(documentAccessLogs.documentId, documentId)).orderBy(desc(documentAccessLogs.createdAt)).limit(50);
  return { doc, versions: actor.role === "user" ? versions.filter((v) => v.status === "active") : versions, access };
}

/** Access-checked, logged, short-lived download grant. */
export async function downloadUrl(db: Executor, actor: Actor, documentId: string, versionNo?: number) {
  const { doc, versions } = await documentDetail(db, actor, documentId);
  const v = versionNo ? versions.find((x) => x.versionNo === versionNo) : versions.find((x) => x.versionNo === doc.currentVersionNo);
  if (!v || v.status !== "active") throw notFound("Document version");
  await db.insert(documentAccessLogs).values({ documentId, versionId: v.id, userId: actor.userId, action: "download", ip: actor.ip ?? null });
  return storage().presignDownload(v.storageKey, v.filename, v.mimeType, 300);
}

export async function archiveDocument(db: Executor, actor: Actor, documentId: string, reason: string) {
  requirePermission(actor, "documents.internal");
  const { doc } = await documentDetail(db, actor, documentId);
  if (actor.role !== "admin") throw forbidden("Only admins can archive documents.");
  await db.update(documents).set({ status: "archived", updatedAt: new Date() }).where(eq(documents.id, doc.id));
  await audit(db, actor, { action: "document.archived", targetType: "document", targetId: doc.id, investorId: doc.investorId, reason });
}
