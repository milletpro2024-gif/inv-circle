import { getDb } from "@/db/client";
import { requireActor } from "@/server/session";
import { listCoordinators } from "@/server/investors";
import { Card, DataTable, EmptyState, Money, PageHeader, StatusBadge } from "@/components/ui";
import { ActionForm, Field, InlineAction } from "@/components/forms";
import { inviteUserAction, setUserStatusAction } from "@/app/actions/ops";
import { formatDateTime } from "@/domain/dates";
import Link from "next/link";

export const metadata = { title: "Coordinators" };

export default async function Page() {
  const actor = await requireActor("admin");
  const db = await getDb();
  const rows = await listCoordinators(db, actor);
  return (
    <>
      <PageHeader title="Coordinators" subtitle="Coordinators manage relationships for assigned investors only. Assign investors from each investor's Coordinators tab." />
      <div className="grid gap-6 xl:grid-cols-[2fr_1fr]">
        <DataTable
          caption="Coordinators"
          basePath="/admin/coordinators"
          rows={rows}
          rowKey={(r) => r.id}
          empty={<EmptyState title="No coordinators yet" body="Invite your first coordinator." />}
          columns={[
            { key: "name", label: "Coordinator", render: (r) => <span><span className="font-medium text-fg">{r.name}</span><span className="block text-xs text-muted">{r.email}{r.title && ` · ${r.title}`}</span></span> },
            { key: "investors", label: "Investors", numeric: true, render: (r) => <Link className="text-cyan" href={`/admin/investors?coordinatorId=${r.id}`}>{r.investors}</Link> },
            { key: "outstanding", label: "Primary portfolio", numeric: true, render: (r) => <Money value={r.outstanding} /> },
            { key: "last", label: "Last sign-in", render: (r) => formatDateTime(r.lastLoginAt) },
            { key: "status", label: "Status", render: (r) => <StatusBadge status={r.status} /> },
            {
              key: "act",
              label: "",
              render: (r) =>
                r.status === "active" ? (
                  <InlineAction action={setUserStatusAction} hidden={{ userId: r.id, status: "deactivated", reason: "Deactivated by admin" }} confirm={`Deactivate ${r.name}? All sessions end and access to assigned investors is revoked immediately.`} className="btn-ghost text-xs">Deactivate</InlineAction>
                ) : r.status === "deactivated" ? (
                  <InlineAction action={setUserStatusAction} hidden={{ userId: r.id, status: "active", reason: "Reactivated by admin" }} className="btn-ghost text-xs">Reactivate</InlineAction>
                ) : null,
            },
          ]}
        />
        <Card title="Invite a coordinator">
          <ActionForm action={inviteUserAction} submitLabel="Create invitation" resetOnSuccess guardUnsaved={false}>
            <input type="hidden" name="role" value="coordinator" />
            <Field label="Full name" name="name" required />
            <Field label="Email" name="email" type="email" required />
            <Field label="Title" name="title" placeholder="Relationship Manager" />
            <Field label="Phone" name="phone" type="tel" />
          </ActionForm>
        </Card>
      </div>
    </>
  );
}
