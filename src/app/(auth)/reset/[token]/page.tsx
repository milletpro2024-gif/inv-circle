import { ActionForm, Field } from "@/components/forms";
import { resetAction } from "@/app/actions/auth";

export const metadata = { title: "Choose a new password" };

export default async function ResetPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return (
    <div>
      <h1 className="text-2xl font-bold tracking-tight">Choose a new password</h1>
      <p className="mt-1 text-sm text-muted">All existing sessions will be signed out.</p>
      <div className="mt-6">
        <ActionForm action={resetAction} submitLabel="Update password" submitClassName="btn-primary w-full" guardUnsaved={false}>
          <input type="hidden" name="token" value={token} />
          <Field label="New password" name="password" type="password" required autoComplete="new-password" hint="At least 12 characters with upper and lower case, a number and a symbol." />
          <Field label="Confirm password" name="confirm" type="password" required autoComplete="new-password" />
        </ActionForm>
      </div>
    </div>
  );
}
