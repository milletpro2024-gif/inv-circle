/**
 * Server-side RBAC. Effective access = role defaults ± per-user overrides,
 * constrained by scope: admin entity access, user investor memberships and
 * *currently effective* coordinator assignments. Scope is re-resolved from the
 * database on every request, so reassignment or deactivation revokes access
 * immediately. Client-supplied IDs are always checked against this scope.
 */
import { and, eq, inArray, isNull, lte, or, gt, sql } from "drizzle-orm";
import type { Executor } from "@/db/client";
import {
  coordinatorAssignments,
  fundingAgreements,
  investorEntities,
  investorMemberships,
  investors,
  permissionOverrides,
  userEntityAccess,
  users,
} from "@/db/schema";
import { today } from "@/domain/dates";
import { forbidden, notFound } from "./errors";

export type Role = "admin" | "coordinator" | "user";
export const ROLE_LABELS: Record<Role, string> = { admin: "Admin", coordinator: "Coordinator", user: "User (Investor)" };

export const PERMISSIONS = [
  "investors.view",
  "investors.create",
  "investors.draft",
  "investors.edit",
  "assignments.manage",
  "coordinators.manage",
  "users.manage",
  "agreements.view",
  "agreements.create",
  "agreements.draft",
  "agreements.amend",
  "agreements.accept",
  "disbursements.record",
  "payments.record",
  "payments.submit",
  "approvals.view",
  "approvals.decide",
  "ledger.view",
  "ledger.adjust",
  "reconciliation.manage",
  "statements.view",
  "documents.view",
  "documents.upload",
  "documents.internal",
  "messages.use",
  "tickets.create",
  "tickets.manage",
  "notes.internal",
  "tasks.manage",
  "reports.view",
  "reports.admin",
  "audit.view",
  "audit.own",
  "settings.manage",
  "jobs.run",
  "simulator.use",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ROLE_DEFAULTS: Record<Role, Permission[]> = {
  admin: PERMISSIONS.filter((p) => !["investors.draft", "agreements.draft", "payments.submit", "agreements.accept", "audit.own"].includes(p)),
  coordinator: [
    "investors.view",
    "investors.draft",
    "agreements.view",
    "agreements.draft",
    "payments.submit",
    "approvals.view",
    "ledger.view",
    "statements.view",
    "documents.view",
    "documents.upload",
    "documents.internal",
    "messages.use",
    "tickets.manage",
    "notes.internal",
    "tasks.manage",
    "reports.view",
    "audit.own",
    "simulator.use",
  ],
  user: [
    "investors.view",
    "agreements.view",
    "agreements.accept",
    "statements.view",
    "documents.view",
    "documents.upload",
    "messages.use",
    "tickets.create",
    "audit.own",
    "simulator.use",
  ],
};

export function roleDefaults(role: Role): Permission[] {
  return ROLE_DEFAULTS[role];
}

export interface Membership {
  investorId: string;
  role: string;
  canUpload: boolean;
  canMessage: boolean;
  canViewStatements: boolean;
}

export interface Actor {
  userId: string;
  role: Role;
  name: string;
  email: string;
  sessionId?: string;
  permissions: Set<Permission>;
  allEntities: boolean;
  entityIds: string[];
  /** For users: active investor memberships. */
  memberships: Membership[];
  /** For coordinators: investor IDs with an assignment effective today. */
  assignedInvestorIds: string[];
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string;
}

export async function loadActor(db: Executor, userId: string, extra: Partial<Actor> = {}): Promise<Actor | null> {
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  if (!u || u.status !== "active") return null;
  const role = u.role as Role;
  const perms = new Set<Permission>(ROLE_DEFAULTS[role]);
  const overrides = await db.select().from(permissionOverrides).where(eq(permissionOverrides.userId, userId));
  for (const o of overrides) {
    if (!PERMISSIONS.includes(o.permission as Permission)) continue;
    if (o.effect === "grant") perms.add(o.permission as Permission);
    else perms.delete(o.permission as Permission);
  }
  let entityIds: string[] = [];
  let memberships: Membership[] = [];
  let assignedInvestorIds: string[] = [];
  if (role === "admin") {
    entityIds = (await db.select({ id: userEntityAccess.entityId }).from(userEntityAccess).where(eq(userEntityAccess.userId, userId))).map((r) => r.id);
  } else if (role === "user") {
    memberships = (
      await db
        .select({
          investorId: investorMemberships.investorId,
          role: investorMemberships.membershipRole,
          canUpload: investorMemberships.canUpload,
          canMessage: investorMemberships.canMessage,
          canViewStatements: investorMemberships.canViewStatements,
        })
        .from(investorMemberships)
        .innerJoin(investors, eq(investors.id, investorMemberships.investorId))
        .where(and(eq(investorMemberships.userId, userId), eq(investorMemberships.status, "active"), inArray(investors.status, ["active", "on_hold", "inactive", "closed"])))
    ).map((m) => m);
  } else if (role === "coordinator") {
    assignedInvestorIds = await activeAssignments(db, userId);
  }
  return {
    userId,
    role,
    name: u.name,
    email: u.email,
    permissions: perms,
    allEntities: u.allEntities,
    entityIds,
    memberships,
    assignedInvestorIds,
    ...extra,
  };
}

export async function activeAssignments(db: Executor, coordinatorId: string, on = today()): Promise<string[]> {
  const rows = await db
    .selectDistinct({ investorId: coordinatorAssignments.investorId })
    .from(coordinatorAssignments)
    .where(
      and(
        eq(coordinatorAssignments.coordinatorId, coordinatorId),
        lte(coordinatorAssignments.effectiveFrom, on),
        or(isNull(coordinatorAssignments.effectiveTo), gt(coordinatorAssignments.effectiveTo, on)),
        isNull(coordinatorAssignments.endedAt),
      ),
    );
  return rows.map((r) => r.investorId);
}

export function can(actor: Actor, perm: Permission): boolean {
  return actor.permissions.has(perm);
}

export function requirePermission(actor: Actor, ...perms: Permission[]): void {
  if (!perms.some((p) => actor.permissions.has(p))) throw forbidden();
}

export function requireRole(actor: Actor, ...roles: Role[]): void {
  if (!roles.includes(actor.role)) throw forbidden();
}

/**
 * Investor scope: "all" or an explicit list of investor IDs the actor may see.
 * Admins with entity restrictions see investors permitted to borrow from (or
 * holding agreements with) those entities.
 */
export async function investorScope(db: Executor, actor: Actor): Promise<"all" | string[]> {
  if (actor.role === "admin") {
    if (actor.allEntities) return "all";
    if (!actor.entityIds.length) return [];
    const viaEntity = await db
      .selectDistinct({ id: investorEntities.investorId })
      .from(investorEntities)
      .where(inArray(investorEntities.entityId, actor.entityIds));
    const viaAgreement = await db
      .selectDistinct({ id: fundingAgreements.investorId })
      .from(fundingAgreements)
      .where(inArray(fundingAgreements.entityId, actor.entityIds));
    return [...new Set([...viaEntity, ...viaAgreement].map((r) => r.id))];
  }
  if (actor.role === "coordinator") return actor.assignedInvestorIds;
  return actor.memberships.map((m) => m.investorId);
}

/** SQL condition restricting a column holding investor IDs to the actor's scope. */
export async function investorScopeSql(db: Executor, actor: Actor, column: Parameters<typeof inArray>[0]) {
  const scope = await investorScope(db, actor);
  if (scope === "all") return sql`true`;
  if (!scope.length) return sql`false`;
  return inArray(column, scope);
}

export async function assertInvestorAccess(db: Executor, actor: Actor, investorId: string): Promise<void> {
  const scope = await investorScope(db, actor);
  if (scope !== "all" && !scope.includes(investorId)) throw notFound("Investor");
}

/** Entity scope for admins (agreements outside an admin's entities are hidden). */
export function entityAllowed(actor: Actor, entityId: string): boolean {
  if (actor.role !== "admin") return true;
  return actor.allEntities || actor.entityIds.includes(entityId);
}

export async function assertAgreementAccess(db: Executor, actor: Actor, agreementId: string) {
  const [a] = await db.select().from(fundingAgreements).where(eq(fundingAgreements.id, agreementId));
  if (!a) throw notFound("Agreement");
  await assertInvestorAccess(db, actor, a.investorId);
  if (!entityAllowed(actor, a.entityId)) throw notFound("Agreement");
  // Investors only ever see agreements that have passed internal approval.
  if (actor.role === "user" && ["draft", "pending_approval", "rejected"].includes(a.status)) throw notFound("Agreement");
  return a;
}

export function membershipFor(actor: Actor, investorId: string): Membership | undefined {
  return actor.memberships.find((m) => m.investorId === investorId);
}
