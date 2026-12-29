import Link from "next/link";
import { ActionForm, Field } from "@/components/forms";
import { loginAction } from "@/app/actions/auth";
import { Flash } from "@/components/ui";

export const metadata = { title: "Sign in" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  return (
    <div>
      <h1 className="text-2xl font-bold tracking-tight">Sign in</h1>
      <p className="mt-1 text-sm text-muted">Access is by invitation only.</p>
      <div className="mt-6">
        <Flash sp={sp} />
        <ActionForm action={loginAction} submitLabel="Sign in" submitClassName="btn-primary w-full" guardUnsaved={false}>
          <Field label="Email" name="email" type="email" required autoComplete="username" />
          <Field label="Password" name="password" type="password" required autoComplete="current-password" />
        </ActionForm>
        <p className="mt-4 text-sm">
          <Link href="/forgot" className="text-cyan hover:underline">
            Forgot your password?
          </Link>
        </p>
      </div>
    </div>
  );
}
