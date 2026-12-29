"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, UploadCloud, CheckCircle2, XCircle } from "lucide-react";

const TYPES = "application/pdf,image/png,image/jpeg,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * Direct upload: request a short-lived signed URL, PUT the file straight to
 * private storage, then ask the server to verify type, size, checksum and scan.
 */
export function UploadDocument({
  investorId,
  agreementId,
  documentId,
  categories,
  allowInternal,
  defaultCategory,
  compact,
}: {
  investorId?: string | null;
  agreementId?: string | null;
  documentId?: string;
  categories: { value: string; label: string }[];
  allowInternal?: boolean;
  defaultCategory?: string;
  compact?: boolean;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState(defaultCategory ?? categories[0]?.value ?? "other");
  const [visibility, setVisibility] = useState("investor");
  const [expiresOn, setExpiresOn] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const router = useRouter();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) return setMsg({ ok: false, text: "Choose a file first." });
    if (file.size > 10 * 1024 * 1024) return setMsg({ ok: false, text: "Files are limited to 10 MB." });
    setBusy(true);
    setMsg(null);
    try {
      const r1 = await fetch("/api/v1/documents/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ documentId, investorId, agreementId, category, title: title || file.name, visibility, filename: file.name, mimeType: file.type || "application/octet-stream", sizeBytes: file.size, expiresOn: expiresOn || null }),
      });
      const j1 = await r1.json();
      if (!r1.ok) throw new Error(j1.error?.message ?? "Upload was refused.");
      const put = await fetch(j1.data.upload.url, { method: "PUT", headers: j1.data.upload.headers, body: file });
      if (!put.ok) throw new Error("Upload to storage failed.");
      const r2 = await fetch(`/api/v1/documents/uploads/${j1.data.versionId}/complete`, { method: "POST" });
      const j2 = await r2.json();
      if (!r2.ok) throw new Error(j2.error?.message ?? "Verification failed.");
      setMsg({ ok: true, text: `Uploaded and verified (v${j2.data.versionNo}, SHA-256 ${String(j2.data.sha256).slice(0, 12)}…).` });
      setFile(null);
      setTitle("");
      (e.target as HTMLFormElement).reset();
      router.refresh();
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className={compact ? "space-y-3" : "card space-y-3 p-4"}>
      {!compact && <p className="text-sm font-semibold">{documentId ? "Upload new version" : "Upload document"}</p>}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 sm:col-span-2">
          <span className="label">File (PDF, PNG, JPEG, CSV, XLSX · max 10 MB)</span>
          <input type="file" accept={TYPES} required onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="input file:mr-3 file:rounded-md file:border-0 file:bg-surface-2 file:px-3 file:py-1 file:text-fg" />
        </label>
        {!documentId && (
          <>
            <label className="flex flex-col gap-1">
              <span className="label">Title</span>
              <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} placeholder={file?.name} />
            </label>
            <label className="flex flex-col gap-1">
              <span className="label">Category</span>
              <select className="input" value={category} onChange={(e) => setCategory(e.target.value)}>
                {categories.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            {allowInternal && (
              <label className="flex flex-col gap-1">
                <span className="label">Visibility</span>
                <select className="input" value={visibility} onChange={(e) => setVisibility(e.target.value)}>
                  <option value="investor">Visible to investor</option>
                  <option value="internal">Internal only</option>
                </select>
              </label>
            )}
            <label className="flex flex-col gap-1">
              <span className="label">Expires on (optional)</span>
              <input type="date" className="input" value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} />
            </label>
          </>
        )}
      </div>
      <button className="btn-primary" disabled={busy}>
        {busy ? <Loader2 size={16} className="animate-spin" /> : <UploadCloud size={16} />} {busy ? "Uploading & scanning…" : "Upload"}
      </button>
      {msg && (
        <p role={msg.ok ? "status" : "alert"} className={`flex items-center gap-2 text-sm ${msg.ok ? "text-emerald" : "text-rose"}`}>
          {msg.ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />} {msg.text}
        </p>
      )}
    </form>
  );
}
