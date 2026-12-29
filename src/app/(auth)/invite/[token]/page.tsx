import Link from "next/link";
import { getDb } from "@/db/client";
import { inspectInvite } from "@/server/auth";
import { ActionForm, Field } from "@/components/forms";
import { acceptInviteAction } from "@/app/actions/auth";
import { Notice } from "@/components/ui";
import { ROLE_LABELS, type Role } from "@/server/rbac";

export const metadata = { title: "Accept invitation" };

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const inv = await inspectInvite(await getDb(), token);
  if (!inv)
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-bold">Invitation unavailable</h1>
        <Notice tone="error">This invitation link is invalid, already used or expired. Ask your administrator to send a new one.</Notice>
        <Link href="/login" className="btn-secondary">
          Go to sign in
        </Link>
      </div>
    );
  return (
    <div>
      <h1 className="text-2xl font-bold tracking-tight">Welcome, {inv.name}</h1>
      <p className="mt-1 text-sm text-muted">
        You have been invited to Investors Circle as <strong className="text-fg-2">{ROLE_LABELS[inv.role as Role]}</strong> ({inv.email}). Create a password to activate your account.
      </p>
      <div className="mt-6">
        <ActionForm action={acceptInviteAction} submitLabel="Activate account" submitClassName="btn-primary w-full" guardUnsaved={false}>
          <input type="hidden" name="token" value={token} />
          <Field label="New password" name="password" type="password" required autoComplete="new-password" hint="At least 12 characters with upper and lower case, a number and a symbol." />
          <Field label="Confirm password" name="confirm" type="password" required autoComplete="new-password" />
        </ActionForm>
      </div>
    </div>
  );
}
