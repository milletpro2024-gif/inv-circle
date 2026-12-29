import Link from "next/link";
import { ActionForm, Field } from "@/components/forms";
import { forgotAction } from "@/app/actions/auth";

export const metadata = { title: "Reset password" };

export default function ForgotPage() {
  return (
    <div>
      <h1 className="text-2xl font-bold tracking-tight">Reset your password</h1>
      <p className="mt-1 text-sm text-muted">We will email a single-use link valid for 30 minutes.</p>
      <div className="mt-6">
        <ActionForm action={forgotAction} submitLabel="Send reset link" submitClassName="btn-primary w-full" guardUnsaved={false}>
          <Field label="Email" name="email" type="email" required autoComplete="username" />
        </ActionForm>
        <p className="mt-4 text-sm">
          <Link href="/login" className="text-cyan hover:underline">
            Back to sign in
          </Link>
        </p>
      </div>
    </div>
  );
}
