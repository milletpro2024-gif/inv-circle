import { redirect } from "next/navigation";
import { ActionForm, Field } from "@/components/forms";
import { confirmMfaAction, mfaSetupData } from "@/app/actions/auth";
import { currentSession, homeFor } from "@/server/session";
import { Notice } from "@/components/ui";

export const metadata = { title: "Set up MFA" };

export default async function MfaSetupPage() {
  const s = await currentSession();
  if (!s) redirect("/login");
  if (s.mfaEnabled) redirect(s.mfaVerified ? homeFor(s.role) : "/mfa");
  const data = await mfaSetupData();
  if (!data) redirect("/login");
  return (
    <div>
      <h1 className="text-2xl font-bold tracking-tight">Set up two-step verification</h1>
      <p className="mt-1 text-sm text-muted">{s.role === "admin" ? "Multi-factor authentication is mandatory for administrators." : "Protect your account with an authenticator app."}</p>
      <div className="mt-5 space-y-4">
        <div className="card flex flex-col items-center gap-3 p-4">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={data.qr} alt="QR code for your authenticator app" width={180} height={180} className="rounded-lg" />
          <p className="text-center text-xs text-muted">Scan with Google Authenticator, Microsoft Authenticator, 1Password or similar. Or enter this key:</p>
          <code className="break-all rounded bg-ink-2 px-2 py-1 text-center font-mono text-xs text-cyan">{data.secret.replace(/(.{4})/g, "$1 ").trim()}</code>
        </div>
        <Notice tone="info">Codes refresh every 30 seconds. Keep your device clock accurate.</Notice>
        <ActionForm action={confirmMfaAction} submitLabel="Verify and enable" submitClassName="btn-primary w-full" guardUnsaved={false}>
          <Field label="6-digit code" name="code" required inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} />
        </ActionForm>
      </div>
    </div>
  );
}
