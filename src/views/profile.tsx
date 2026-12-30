import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { listLoginHistory, listSessions } from "@/server/auth";
import { users } from "@/db/schema";
import { eq } from "drizzle-orm";
import { Card, DL, PageHeader, StatusBadge } from "@/components/ui";
import { ActionForm, Field, InlineAction } from "@/components/forms";
import { changePasswordAction, disableMfaAction, revokeSessionAction, updateProfileAction } from "@/app/actions/ops";
import { formatDateTime } from "@/domain/dates";
import Link from "next/link";

export async function ProfileView({ role }: { role: "admin" | "coordinator" | "user" }) {
  const actor = await requireActor(role);
  const db = await getDb();
  const [[u], sessions, history] = await Promise.all([db.select().from(users).where(eq(users.id, actor.userId)), listSessions(db, actor.userId), listLoginHistory(db, actor.userId)]);
  return (
    <>
      <PageHeader title="Profile & security" />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Your details">
          <DL items={[["Name", u.name], ["Email", u.email], ["Phone", u.phone], ["Member since", formatDateTime(u.createdAt)]]} />
          <div className="mt-4">
            <ActionForm action={updateProfileAction} submitLabel="Update phone" guardUnsaved={false}>
              <Field label="Phone (for optional WhatsApp/SMS alerts)" name="phone" defaultValue={u.phone} type="tel" />
            </ActionForm>
          </div>
          {actor.role === "user" && <p className="mt-3 text-xs text-subtle">To change your legal name, email or bank details, raise a support ticket — changes are verified and approved by the team.</p>}
        </Card>
        <Card title="Two-step verification">
          {u.mfaEnabled && (u.mfaRequired || u.role === "admin") ? (
            <p className="text-sm"><StatusBadge status="active" label="Enabled" /> Mandatory for your role.</p>
          ) : u.mfaEnabled ? (
            <>
              <p className="mb-3 text-sm"><StatusBadge status="active" label="Enabled" /> Your account is protected with an authenticator app.</p>
              <ActionForm action={disableMfaAction} submitLabel="Disable" submitClassName="btn-danger" guardUnsaved={false}>
                <Field label="Current 6-digit code" name="code" required inputMode="numeric" />
              </ActionForm>
            </>
          ) : (
            <>
              <p className="mb-3 text-sm text-muted">Add an authenticator app for stronger protection.</p>
              <Link href="/mfa/setup" className="btn-primary">Set up</Link>
            </>
          )}
        </Card>
        <Card title="Change password">
          <ActionForm action={changePasswordAction} submitLabel="Change password" resetOnSuccess guardUnsaved={false}>
            <Field label="Current password" name="current" type="password" required autoComplete="current-password" />
            <Field label="New password" name="next" type="password" required autoComplete="new-password" />
            <Field label="Confirm new password" name="confirm" type="password" required autoComplete="new-password" />
          </ActionForm>
        </Card>
        {actor.role !== "user" && (<>
        <Card title="Active sessions">
          <ul className="space-y-2 text-sm">
            {sessions.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-2">
                <span className="min-w-0"><span className="block truncate">{s.userAgent ?? "Unknown device"}</span><span className="text-xs text-muted">{s.ip} · last active {formatDateTime(s.lastSeenAt)}{s.id === actor.sessionId && " · this device"}</span></span>
                {s.id !== actor.sessionId && <InlineAction action={revokeSessionAction} hidden={{ sessionId: s.id }} className="btn-ghost text-xs">Sign out</InlineAction>}
              </li>
            ))}
          </ul>
        </Card>
        <Card title="Sign-in history" className="lg:col-span-2">
          <table className="data-table text-xs">
            <thead><tr><th>Time</th><th>Result</th><th>Detail</th><th>IP</th><th>Device</th></tr></thead>
            <tbody>{history.map((h) => <tr key={h.id}><td>{formatDateTime(h.createdAt)}</td><td><StatusBadge status={h.success ? "succeeded" : "failed"} /></td><td>{h.reason}</td><td>{h.ip}</td><td className="max-w-xs truncate">{h.userAgent}</td></tr>)}</tbody>
          </table>
        </Card>
        </>)}
      </div>
    </>
  );
}
