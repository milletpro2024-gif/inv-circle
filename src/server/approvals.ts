/**
 * Maker-checker approvals. High-impact actions are captured as immutable
 * requests holding exact before/after values, reason and proof. A checker
 * (never the maker) approves; when the configured number of approvals is
 * reached the registered handler applies the change in the same transaction,
 * after verifying the underlying record version has not changed.
 */
import { and, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { DB, Executor, Tx } from "@/db/client";
import { approvalActions, approvalPolicies, approvalRequests, investors, users } from "@/db/schema";
import { dec } from "@/domain/money";
import { audit } from "./audit";
import { AppError, forbidden, invalid, invalidState, notFound, toAppError } from "./errors";
import { nextCode } from "./ids";
import { emit } from "./notifications";
import { type Actor, assertInvestorAccess, can, entityAllowed, investorScope, requirePermission } from "./rbac";

export type ApprovalAction =
  | "investor_activate"
  | "agreement_create"
  | "agreement_amend"
  | "disbursement_post"
  | "payment_post"
  | "waiver"
  | "adjustment"
  | "reversal"
  | "bank_details_change"
  | "settlement"
  | "capitalisation";

export const ACTION_LABELS: Record<ApprovalAction, string> = {
  investor_activate: "Investor onboarding",
  agreement_create: "New agreement",
  agreement_amend: "Agreement amendment / rate change",
  disbursement_post: "Capital receipt",
  payment_post: "Repayment posting",
  waiver: "Waiver",
  adjustment: "Ledger adjustment",
  reversal: "Reversal",
  bank_details_change: "Bank details change",
  settlement: "Final settlement",
  capitalisation: "Interest capitalisation",
};

export type ApprovalRequest = typeof approvalRequests.$inferSelect;

export interface Handler {
  apply(tx: Tx, req: ApprovalRequest, checker: Actor): Promise<void>;
  reject?(tx: Tx, req: ApprovalRequest, checker: Actor): Promise<void>;
}

const handlers = new Map<ApprovalAction, Handler>();
export function registerHandler(action: ApprovalAction, h: Handler) {
  handlers.set(action, h);
}

async function loadHandlers() {
  await import("./approval-handlers");
}

export interface CreateRequestInput {
  action: ApprovalAction;
  targetType: string;
  targetId?: string | null;
  targetVersion?: number | null;
  entityId?: string | null;
  investorId?: string | null;
  agreementId?: string | null;
  amount?: string | null;
  currency?: string | null;
  before?: unknown;
  after: unknown;
  reason: string;
  proofDocumentIds?: string[];
  backdated?: boolean;
  resubmissionOf?: string | null;
}

async function requiredApprovalsFor(db: Executor, input: CreateRequestInput): Promise<number> {
  const actions = input.backdated ? [input.action, "backdated_entry"] : [input.action];
  const policies = await db
    .select()
    .from(approvalPolicies)
    .where(
      and(
        eq(approvalPolicies.active, true),
        inArray(approvalPolicies.action, actions),
        input.entityId ? or(isNull(approvalPolicies.entityId), eq(approvalPolicies.entityId, input.entityId)) : isNull(approvalPolicies.entityId),
      ),
    );
  let required = 1;
  for (const p of policies) {
    if (!input.amount || dec(input.amount).gte(p.minAmount)) required = Math.max(required, p.requiredApprovals);
  }
  return required;
}

export async function createApprovalRequest(db: Executor, actor: Actor, input: CreateRequestInput): Promise<ApprovalRequest> {
  if (!input.reason?.trim()) throw invalid("A reason is required for every approval request.");
  if (input.investorId) await assertInvestorAccess(db, actor, input.investorId);
  const required = await requiredApprovalsFor(db, input);
  const code = await nextCode(db, "APR");
  const [req] = await db
    .insert(approvalRequests)
    .values({
      code,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId ?? null,
      targetVersion: input.targetVersion ?? null,
      entityId: input.entityId ?? null,
      investorId: input.investorId ?? null,
      agreementId: input.agreementId ?? null,
      amount: input.amount ?? null,
      currency: input.currency ?? null,
      before: (input.before ?? null) as never,
      after: { ...(input.after as object), ...(input.backdated ? { backdated: true } : {}) } as never,
      reason: input.reason.trim(),
      proofDocumentIds: input.proofDocumentIds ?? [],
      requiredApprovals: required,
      makerId: actor.userId,
      resubmissionOf: input.resubmissionOf ?? null,
      requestVersion: 1,
    })
    .returning();
  await db.insert(approvalActions).values({ requestId: req.id, actorId: actor.userId, decision: "submit", comment: input.reason.trim() });
  await audit(db, actor, {
    action: "approval.submitted",
    targetType: input.targetType,
    targetId: input.targetId,
    investorId: input.investorId,
    approvalRequestId: req.id,
    reason: input.reason,
    changes: { before: input.before, after: input.after },
  });
  await emit(db, "approval.pending", req.id, {
    audience: ["admins"],
    investorId: input.investorId,
    excludeUserId: actor.userId,
    title: `${ACTION_LABELS[input.action]} awaiting approval (${code})`,
    body: `${actor.name} submitted ${ACTION_LABELS[input.action].toLowerCase()} for review: ${input.reason.trim()}`,
    link: `/admin/approvals/${req.id}`,
  });
  return req;
}

export async function decideApproval(
  db: DB,
  actor: Actor,
  requestId: string,
  decision: "approve" | "reject",
  comment: string,
): Promise<ApprovalRequest> {
  await loadHandlers();
  try {
    return await db.transaction(async (tx) => {
      const [req] = await tx.select().from(approvalRequests).where(eq(approvalRequests.id, requestId)).for("update");
      if (!req) throw notFound("Approval request");
      if (req.investorId) await assertInvestorAccess(tx, actor, req.investorId);
      if (req.entityId && !entityAllowed(actor, req.entityId)) throw notFound("Approval request");
      if (req.status !== "pending") throw invalidState(`This request is already ${req.status}.`);
      requirePermission(actor, "approvals.decide");
      if (req.makerId === actor.userId) throw forbidden("You cannot approve or reject your own request (maker-checker).");
      const prior = await tx.select().from(approvalActions).where(and(eq(approvalActions.requestId, req.id), eq(approvalActions.actorId, actor.userId), eq(approvalActions.decision, "approve")));
      if (prior.length) throw forbidden("You have already approved this request; another checker must approve.");
      if (decision === "reject" && !comment.trim()) throw invalid("A rejection comment is required.");

      await tx.insert(approvalActions).values({ requestId: req.id, actorId: actor.userId, decision, comment: comment.trim() || null, step: req.approvalsCount + 1 });
      if (decision === "reject") {
        const h = handlers.get(req.action as ApprovalAction);
        await h?.reject?.(tx, req, actor);
        const [updated] = await tx.update(approvalRequests).set({ status: "rejected", decidedAt: new Date() }).where(eq(approvalRequests.id, req.id)).returning();
        await audit(tx, actor, { action: "approval.rejected", targetType: req.targetType, targetId: req.targetId, investorId: req.investorId, approvalRequestId: req.id, reason: comment });
        await emit(tx, "approval.decided", `${req.id}:rejected`, {
          userIds: [req.makerId],
          title: `${req.code} rejected`,
          body: `Your request was rejected: ${comment}`,
          link: `/admin/approvals/${req.id}`,
        });
        return updated;
      }
      const count = req.approvalsCount + 1;
      if (count < req.requiredApprovals) {
        const [updated] = await tx.update(approvalRequests).set({ approvalsCount: count }).where(eq(approvalRequests.id, req.id)).returning();
        await audit(tx, actor, { action: "approval.partially_approved", targetType: req.targetType, targetId: req.targetId, investorId: req.investorId, approvalRequestId: req.id, reason: comment || null });
        return updated;
      }
      const h = handlers.get(req.action as ApprovalAction);
      if (!h) throw new AppError("internal", `No handler registered for ${req.action}`);
      await h.apply(tx, { ...req, approvalsCount: count }, actor);
      const [updated] = await tx
        .update(approvalRequests)
        .set({ status: "applied", approvalsCount: count, decidedAt: new Date(), applyError: null })
        .where(eq(approvalRequests.id, req.id))
        .returning();
      await audit(tx, actor, {
        action: "approval.applied",
        targetType: req.targetType,
        targetId: req.targetId,
        investorId: req.investorId,
        approvalRequestId: req.id,
        reason: comment || null,
        changes: { before: req.before, after: req.after },
      });
      const makerRole = (await tx.select({ role: users.role }).from(users).where(eq(users.id, req.makerId)))[0]?.role;
      await emit(tx, "approval.decided", `${req.id}:applied`, {
        userIds: [req.makerId],
        title: `${req.code} approved`,
        body: `${ACTION_LABELS[req.action as ApprovalAction]} was approved and applied.`,
        link: makerRole === "coordinator" ? `/coordinator/overview` : `/admin/approvals/${req.id}`,
      });
      return updated;
    });
  } catch (e) {
    const err = toAppError(e);
    // Record a failed apply (e.g. stale target version) outside the rolled-back transaction.
    if (decision === "approve" && (err.code === "conflict" || err.code === "invalid_state" || err.code === "validation_failed")) {
      const [req] = await db.select().from(approvalRequests).where(eq(approvalRequests.id, requestId));
      if (req && req.status === "pending" && req.makerId !== actor.userId && can(actor, "approvals.decide")) {
        await db.update(approvalRequests).set({ applyError: err.message }).where(eq(approvalRequests.id, requestId));
      }
    }
    throw err;
  }
}

export async function cancelApproval(db: DB, actor: Actor, requestId: string, reason: string) {
  await loadHandlers();
  return db.transaction(async (tx) => {
    const [req] = await tx.select().from(approvalRequests).where(eq(approvalRequests.id, requestId)).for("update");
    if (!req) throw notFound("Approval request");
    if (req.makerId !== actor.userId) throw forbidden("Only the maker can withdraw a request.");
    if (req.status !== "pending") throw invalidState(`This request is already ${req.status}.`);
    await tx.insert(approvalActions).values({ requestId: req.id, actorId: actor.userId, decision: "cancel", comment: reason });
    await handlers.get(req.action as ApprovalAction)?.reject?.(tx, req, actor);
    await tx.update(approvalRequests).set({ status: "cancelled", decidedAt: new Date() }).where(eq(approvalRequests.id, req.id));
    await audit(tx, actor, { action: "approval.cancelled", targetType: req.targetType, targetId: req.targetId, investorId: req.investorId, approvalRequestId: req.id, reason });
  });
}

/** Version check used by handlers before applying a change. */
export function assertVersion(current: number, expected: number | null | undefined, what: string) {
  if (expected !== null && expected !== undefined && current !== expected) {
    throw invalidState(`${what} changed after this request was submitted (version ${expected} → ${current}). Reject and resubmit.`);
  }
}

export async function listApprovals(db: Executor, actor: Actor, filter: { status?: string; mine?: boolean; limit?: number } = {}) {
  requirePermission(actor, "approvals.view", "approvals.decide");
  const scope = await investorScope(db, actor);
  const conds = [];
  if (filter.status) conds.push(eq(approvalRequests.status, filter.status));
  if (actor.role === "coordinator" || filter.mine) conds.push(eq(approvalRequests.makerId, actor.userId));
  if (scope !== "all") {
    conds.push(scope.length ? or(inArray(approvalRequests.investorId, scope), isNull(approvalRequests.investorId)) : isNull(approvalRequests.investorId));
  }
  const rowsOut = await db
    .select({ r: approvalRequests, makerName: users.name, investorName: investors.legalName })
    .from(approvalRequests)
    .innerJoin(users, eq(users.id, approvalRequests.makerId))
    .leftJoin(investors, eq(investors.id, approvalRequests.investorId))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(approvalRequests.createdAt))
    .limit(filter.limit ?? 200);
  return rowsOut.filter((x) => !x.r.entityId || entityAllowed(actor, x.r.entityId));
}

export async function getApproval(db: Executor, actor: Actor, id: string) {
  requirePermission(actor, "approvals.view", "approvals.decide");
  const [r] = await db
    .select({ r: approvalRequests, makerName: users.name, investorName: investors.legalName })
    .from(approvalRequests)
    .innerJoin(users, eq(users.id, approvalRequests.makerId))
    .leftJoin(investors, eq(investors.id, approvalRequests.investorId))
    .where(eq(approvalRequests.id, id));
  if (!r) throw notFound("Approval request");
  if (r.r.investorId) await assertInvestorAccess(db, actor, r.r.investorId);
  if (actor.role === "coordinator" && r.r.makerId !== actor.userId) throw notFound("Approval request");
  const actions = await db
    .select({ a: approvalActions, actorName: users.name })
    .from(approvalActions)
    .innerJoin(users, eq(users.id, approvalActions.actorId))
    .where(eq(approvalActions.requestId, id))
    .orderBy(approvalActions.createdAt);
  return { ...r, actions };
}

export async function pendingCount(db: Executor, actor: Actor): Promise<number> {
  if (!can(actor, "approvals.decide")) return 0;
  const list = await listApprovals(db, actor, { status: "pending" });
  return list.filter((x) => x.r.makerId !== actor.userId).length;
}

export { gte, lte };
