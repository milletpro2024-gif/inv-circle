import { api } from "@/server/api";
import { finalizeUpload } from "@/server/documents";

export const runtime = "nodejs";

/** POST — verify size, type signature, checksum and malware scan; activate the version. */
export const POST = api<{ versionId: string }>(async ({ db, actor }, { versionId }) => finalizeUpload(db, actor, versionId), { permission: ["documents.upload"], rate: 60 });
