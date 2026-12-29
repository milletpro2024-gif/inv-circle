import { getDb } from "@/db/client";
import { listTasks } from "@/server/communication";
import { listInvestors } from "@/server/investors";
import type { Actor } from "@/server/rbac";
import { Card, DataTable, DateText, EmptyState, PageHeader, StatusBadge, Tabs, humanize, sp1 } from "@/components/ui";
import { ActionForm, Field, InlineAction, SelectField, TextArea } from "@/components/forms";
import { createTaskAction, taskStatusAction } from "@/app/actions/ops";
import { today } from "@/domain/dates";

export async function TasksView({ actor, sp, base, kind }: { actor: Actor; sp: Record<string, string | string[] | undefined>; base: string; kind?: "follow_up" }) {
  const db = await getDb();
  const status = sp1(sp.tab) ?? "open";
  const [tasks, inv] = await Promise.all([listTasks(db, actor, { status: status === "all" ? undefined : status, kind: kind ?? sp1(sp.kind) }), listInvestors(db, actor, { pageSize: 200 })]);
  const title = kind === "follow_up" ? "Follow-ups" : "Tasks";
  return (
    <>
      <PageHeader title={title} subtitle={kind === "follow_up" ? "Scheduled follow-ups and reminders for your investors. History is retained through reassignment." : "Your internal task queue."} />
      <div className="grid gap-6 xl:grid-cols-[2fr_1fr]">
        <div>
          <Tabs base={`${base}/${kind === "follow_up" ? "follow-ups" : "tasks"}`} active={status} tabs={[{ key: "open", label: "Open" }, { key: "done", label: "Done" }, { key: "all", label: "All" }]} />
          <DataTable
            caption={title}
            basePath={`${base}/tasks`}
            rows={tasks}
            rowKey={(t) => t.t.id}
            empty={<EmptyState title={`No ${title.toLowerCase()}`} />}
            columns={[
              { key: "title", label: "Task", render: (t) => <span><span className="font-medium text-fg">{t.t.title}</span>{t.t.detail && <span className="block text-xs text-muted">{t.t.detail}</span>}</span> },
              { key: "kind", label: "Type", render: (t) => humanize(t.t.kind) },
              { key: "inv", label: "Investor", render: (t) => t.investorName ?? "—" },
              { key: "due", label: "Due", render: (t) => (t.t.dueDate ? <span className={t.t.dueDate < today() && t.t.status !== "done" ? "text-rose" : ""}><DateText value={t.t.dueDate} />{t.t.dueDate < today() && t.t.status !== "done" ? " (overdue)" : ""}</span> : "—") },
              { key: "owner", label: "Owner", render: (t) => t.owner },
              { key: "status", label: "Status", render: (t) => <StatusBadge status={t.t.status} /> },
              { key: "act", label: "", render: (t) => (t.t.status !== "done" ? <InlineAction action={taskStatusAction} hidden={{ taskId: t.t.id, status: "done" }} className="btn-ghost text-xs">Mark done</InlineAction> : <InlineAction action={taskStatusAction} hidden={{ taskId: t.t.id, status: "open" }} className="btn-ghost text-xs">Reopen</InlineAction>) },
            ]}
          />
        </div>
        <Card title={kind === "follow_up" ? "New follow-up" : "New task"}>
          <ActionForm action={createTaskAction} submitLabel="Create" resetOnSuccess guardUnsaved={false}>
            <Field label="Title" name="title" required maxLength={200} />
            <SelectField label="Type" name="kind" required defaultValue={kind ?? "task"} options={[{ value: "task", label: "Task" }, { value: "follow_up", label: "Follow-up" }, { value: "reminder", label: "Reminder" }, { value: "document_request", label: "Document request" }]} />
            <SelectField label="Investor" name="investorId" options={inv.rows.map((i) => ({ value: i.id, label: i.legalName }))} />
            <Field label="Due date" name="dueDate" type="date" />
            <TextArea label="Detail" name="detail" rows={2} />
          </ActionForm>
        </Card>
      </div>
    </>
  );
}
