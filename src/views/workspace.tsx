import { getDb } from "@/db/client";
import { Shell, type NavItem } from "@/components/shell";
import { logoutAction } from "@/app/actions/auth";
import { unreadCount } from "@/server/notifications";
import { pendingCount } from "@/server/approvals";
import { requireActor } from "@/server/session";
import type { Role } from "@/server/rbac";
import { ROLE_LABELS } from "@/server/rbac";

export async function Workspace({ role, children }: { role: Role; children: React.ReactNode }) {
  const actor = await requireActor(role);
  const db = await getDb();
  const [unread, pending] = await Promise.all([unreadCount(db, actor.userId), role === "admin" ? pendingCount(db, actor) : Promise.resolve(0)]);
  const nav: Record<Role, NavItem[]> = {
    admin: [
      { href: "/admin/overview", label: "Overview", icon: "overview" },
      { href: "/admin/investors", label: "Investors", icon: "investors" },
      { href: "/admin/coordinators", label: "Coordinators", icon: "coordinators" },
      { href: "/admin/agreements", label: "Agreements", icon: "agreements" },
      { href: "/admin/disbursements", label: "Disbursements", icon: "disbursements" },
      { href: "/admin/repayments", label: "Repayments", icon: "repayments" },
      { href: "/admin/ledger", label: "Ledger", icon: "ledger" },
      { href: "/admin/approvals", label: "Approvals", icon: "approvals", badge: pending },
      { href: "/admin/reconciliation", label: "Reconciliation", icon: "reconciliation" },
      { href: "/admin/reports", label: "Reports", icon: "reports" },
      { href: "/admin/documents", label: "Documents", icon: "documents" },
      { href: "/admin/communication", label: "Communication", icon: "communication" },
      { href: "/admin/audit", label: "Audit", icon: "audit" },
      { href: "/admin/settings", label: "Settings", icon: "settings" },
    ],
    coordinator: [
      { href: "/coordinator/overview", label: "Overview", icon: "overview" },
      { href: "/coordinator/investors", label: "Assigned Investors", icon: "investors" },
      { href: "/coordinator/agreements", label: "Agreements", icon: "agreements" },
      { href: "/coordinator/tasks", label: "Tasks", icon: "tasks" },
      { href: "/coordinator/documents", label: "Documents", icon: "documents" },
      { href: "/coordinator/queries", label: "Queries", icon: "queries" },
      { href: "/coordinator/follow-ups", label: "Follow-ups", icon: "followups" },
      { href: "/coordinator/communication", label: "Communication", icon: "communication" },
      { href: "/coordinator/reports", label: "Reports", icon: "reports" },
    ],
    user: [
      { href: "/portal/overview", label: "Overview", icon: "overview" },
      { href: "/portal/funding", label: "My Funding", icon: "funding" },
      { href: "/portal/agreements", label: "Agreements", icon: "agreements" },
      { href: "/portal/interest", label: "Interest", icon: "interest" },
      { href: "/portal/repayments", label: "Repayments", icon: "receipts" },
      { href: "/portal/statements", label: "Statements", icon: "statements" },
      { href: "/portal/documents", label: "Documents", icon: "documents" },
      { href: "/portal/coordinator", label: "My Coordinator", icon: "coordinator" },
      { href: "/portal/support", label: "Support", icon: "support" },
      { href: "/portal/profile", label: "Profile", icon: "profile" },
    ],
  };
  return (
    <Shell nav={nav[role]} user={{ name: actor.name, email: actor.email }} roleLabel={ROLE_LABELS[role]} unread={unread} searchAction={role === "admin" ? "/admin/search" : role === "coordinator" ? "/coordinator/investors" : undefined} logout={logoutAction} profileHref={role === "admin" ? "/admin/profile" : role === "coordinator" ? "/coordinator/profile" : "/portal/profile"} showNotifications={role !== "user"}>
      {children}
    </Shell>
  );
}
