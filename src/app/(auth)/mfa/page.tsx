import { redirect } from "next/navigation";
import { ActionForm, Field } from "@/components/forms";
import { verifyMfaAction, logoutAction } from "@/app/actions/auth";
import { currentSession, homeFor } from "@/server/session";

export const metadata = { title: "Verify sign-in" };

export default async function MfaPage() {
  const s = await currentSession();
  if (!s) redirect("/login");
  if (s.mfaEnrollRequired) redirect("/mfa/setup");
  if (s.mfaVerified) redirect(homeFor(s.role));
  return (
    <div>
      <h1 className="text-2xl font-bold tracking-tight">Two-step verification</h1>
      <p className="mt-1 text-sm text-muted">Enter the 6-digit code from your authenticator app.</p>
      <div className="mt-6">
        <ActionForm action={verifyMfaAction} submitLabel="Verify" submitClassName="btn-primary w-full" guardUnsaved={false}>
          <Field label="Authentication code" name="code" required inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} />
        </ActionForm>
        <form action={logoutAction} className="mt-4">
          <button className="text-sm text-muted hover:text-fg">Use a different account</button>
        </form>
      </div>
    </div>
  );
}
