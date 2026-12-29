"use server";

/**
 * Server actions for all workspaces. Every action re-resolves the actor and
 * delegates to domain services, which enforce permissions and scope themselves.
 */
import { eq, sql } from "drizzle-orm";
import { act, optStr, str, type ActionState } from "@/server/action";
import { approvalPolicies, benchmarkRates, businessEntities, holidays, investorMemberships, notificationPreferences, permissionOverrides, settings, users } from "@/db/schema";
import { addNote, assignCoordinator, createInvestor, endAssignment, requestBankDetailsChange, revealProtectedField, setInvestorStatus, updateInvestor } from "@/server/investors";
import { changePassword, disableMfa, inviteUser, resetUserMfa, revokeSession, setUserStatus } from "@/server/auth";
import { acceptAgreement, cancelAgreement, createAgreement, markSigned, requestAmendment, submitAgreement, updateDraftTerms } from "@/server/agreements";
import { cancelApproval, decideApproval } from "@/server/approvals";
import { previewAllocation, recordDisbursement, recordPayment, requestAdjustment, requestCapitalisation, requestReversal, requestSettlement, requestWaiver } from "@/server/payments";
import { ignoreItem, importBankStatement, manualMatch } from "@/server/reconciliation";
import { runDailyJob, runDispatchJob } from "@/server/jobs";
import { closeThread, createTask, createThread, createTicket, postMessage, replyTicket, setTaskStatus, updateTicket } from "@/server/communication";
import { archiveDocument } from "@/server/documents";
import { generateSchedule, validateTerms } from "@/domain/interest";
import { markAllRead } from "@/server/notifications";
import { audit } from "@/server/audit";
import { requirePermission, PERMISSIONS, type Permission } from "@/server/rbac";
import { today } from "@/domain/dates";
import { invalid } from "@/server/errors";
import { formatMoney } from "@/domain/money";

const lines = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

// ─────────── Investors & coordinators ───────────

export async function createInvestorAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const reps = lines(str(fd, "representatives")).map((l) => {
      const [name, designation, email, phone, signatory] = l.split(",").map((x) => x.trim());
      return { name, designation, email, phone, isAuthorisedSignatory: /^(y|yes|true|1)$/i.test(signatory ?? "") };
    });
    const inv = await createInvestor(db, actor, {
      kind: str(fd, "kind") as "individual",
      legalName: str(fd, "legalName"),
      organisation: optStr(fd, "organisation"),
      email: str(fd, "email"),
      phone: optStr(fd, "phone"),
      address: { line1: optStr(fd, "line1"), line2: optStr(fd, "line2"), city: optStr(fd, "city"), state: optStr(fd, "state"), postcode: optStr(fd, "postcode"), country: optStr(fd, "country") ?? "India" },
      idType: optStr(fd, "idType"),
      idNumber: optStr(fd, "idNumber"),
      bankName: optStr(fd, "bankName"),
      bankIfsc: optStr(fd, "bankIfsc"),
      bankAccount: optStr(fd, "bankAccount"),
      onboardingDate: optStr(fd, "onboardingDate"),
      defaultCurrency: str(fd, "defaultCurrency") || "INR",
      entityIds: fd.getAll("entityIds").map(String).filter(Boolean),
      representatives: reps,
      primaryCoordinatorId: optStr(fd, "primaryCoordinatorId"),
      note: optStr(fd, "note"),
    });
    const base = actor.role === "admin" ? "/admin" : "/coordinator";
    return { message: inv.status === "active" ? `Investor ${inv.code} created.` : `Draft ${inv.code} submitted for admin review.`, data: { redirect: `${base}/investors/${inv.id}` } };
  });
}

export async function updateInvestorAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await updateInvestor(db, actor, str(fd, "investorId"), {
      legalName: str(fd, "legalName"),
      organisation: optStr(fd, "organisation"),
      email: str(fd, "email"),
      phone: optStr(fd, "phone"),
      address: { line1: optStr(fd, "line1"), line2: optStr(fd, "line2"), city: optStr(fd, "city"), state: optStr(fd, "state"), postcode: optStr(fd, "postcode"), country: optStr(fd, "country") },
      idType: optStr(fd, "idType"),
      idNumber: optStr(fd, "idNumber"),
      defaultCurrency: str(fd, "defaultCurrency") || "INR",
      entityIds: fd.getAll("entityIds").map(String).filter(Boolean),
      version: Number(str(fd, "version")),
    });
    return "Investor profile updated.";
  });
}

export async function setInvestorStatusAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await setInvestorStatus(db, actor, str(fd, "investorId"), str(fd, "status") as "active", str(fd, "reason") || "Status change");
    return "Status updated.";
  });
}

export async function bankChangeAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const r = await requestBankDetailsChange(db, actor, str(fd, "investorId"), { bankName: str(fd, "bankName"), bankIfsc: str(fd, "bankIfsc"), bankAccount: str(fd, "bankAccount"), reason: str(fd, "reason") });
    return `Bank detail change submitted for approval (${r.code}).`;
  });
}

export async function revealFieldAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const v = await revealProtectedField(db, actor, str(fd, "investorId"), str(fd, "field") as "bankAccount", str(fd, "reason") || "Operational need");
    return { message: "Value revealed (this access was audited).", data: { secret: v ?? "—" } };
  });
}

export async function assignCoordinatorAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await assignCoordinator(db, actor, {
      investorId: str(fd, "investorId"),
      coordinatorId: str(fd, "coordinatorId"),
      role: str(fd, "role") as "primary",
      effectiveFrom: str(fd, "effectiveFrom") || today(),
      effectiveTo: optStr(fd, "effectiveTo"),
      reason: str(fd, "reason"),
    });
    return "Coordinator assignment saved.";
  });
}

export async function endAssignmentAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await endAssignment(db, actor, str(fd, "assignmentId"), "Ended by admin");
    return "Assignment ended; access revoked.";
  });
}

export async function addNoteAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await addNote(db, actor, str(fd, "investorId"), { kind: (str(fd, "kind") || "internal_note") as "internal_note", body: str(fd, "body"), contactAt: optStr(fd, "contactAt") });
    return "Note saved.";
  });
}

export async function inviteUserAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const r = await inviteUser(db, actor, {
      email: str(fd, "email"),
      name: str(fd, "name"),
      role: str(fd, "role") as "user",
      phone: optStr(fd, "phone"),
      title: optStr(fd, "title"),
      investorId: optStr(fd, "investorId"),
      membershipRole: (optStr(fd, "membershipRole") ?? "owner") as "owner",
      allEntities: fd.get("allEntities") !== "off",
    });
    return { message: "Invitation created. Share this single-use link through an approved private channel (valid 72 hours):", data: { secret: r.inviteUrl } };
  });
}

export async function setUserStatusAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await setUserStatus(db, actor, str(fd, "userId"), str(fd, "status") as "active", str(fd, "reason") || "Admin action");
    return "User status updated.";
  });
}

export async function resetMfaAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await resetUserMfa(db, actor, str(fd, "userId"), "MFA reset by admin");
    return "MFA reset; the user must enrol again at next sign-in.";
  });
}

export async function membershipAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    requirePermission(actor, "users.manage");
    const id = str(fd, "membershipId");
    const status = str(fd, "status");
    await db.update(investorMemberships).set({ status, revokedAt: status === "revoked" ? new Date() : null }).where(eq(investorMemberships.id, id));
    await audit(db, actor, { action: `membership.${status}`, targetType: "membership", targetId: id });
    return status === "revoked" ? "Membership revoked; access removed immediately." : "Membership restored.";
  });
}

export async function permissionOverrideAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    requirePermission(actor, "users.manage");
    const perm = str(fd, "permission") as Permission;
    if (!PERMISSIONS.includes(perm)) throw invalid("Unknown permission.");
    const effect = str(fd, "effect");
    const userId = str(fd, "userId");
    if (effect === "remove") await db.delete(permissionOverrides).where(sql`${permissionOverrides.userId} = ${userId} and ${permissionOverrides.permission} = ${perm}`);
    else
      await db
        .insert(permissionOverrides)
        .values({ userId, permission: perm, effect, reason: optStr(fd, "reason"), createdBy: actor.userId })
        .onConflictDoUpdate({ target: [permissionOverrides.userId, permissionOverrides.permission], set: { effect, reason: optStr(fd, "reason") } });
    await audit(db, actor, { action: "permission.override", targetType: "user", targetId: userId, changes: { permission: perm, effect } });
    return "Permission override saved.";
  });
}

// ─────────── Agreements ───────────

export async function previewTermsAction(_: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const terms = JSON.parse(str(fd, "terms") || "{}");
    const v = validateTerms(terms);
    if (!v.ok) return { ok: false, error: "Terms are not valid yet.", details: v.errors, at: Date.now() };
    const s = generateSchedule(v.terms!, { trusted: true });
    const overrides = v.terms!.interest.periodOverrides ?? [];
    // Calculated (pre-override) interest per instalment, shown beside any edited amount.
    const plain = overrides.length ? generateSchedule({ ...v.terms!, interest: { ...v.terms!.interest, periodOverrides: null } }, { trusted: true }) : s;
    const unmatched = overrides.filter((o) => !s.instalments.some((i) => i.periodStart === o.periodStart && i.periodEnd === o.periodEnd));
    if (unmatched.length) v.warnings.push(`${unmatched.length} interest override(s) no longer match an instalment period and are ignored. Remove them or re-add them for the new dates.`);
    return {
      ok: true,
      at: Date.now(),
      data: {
        schedule: { totals: s.totals, nominal: s.nominalAnnualRate, effective: s.effectiveAnnualRate, emi: s.emiAmount ?? null, assumptions: s.assumptions, warnings: v.warnings, instalments: s.instalments.map((i, k) => ({ seq: i.seq, periodStart: i.periodStart, periodEnd: i.periodEnd, calculatedInterest: plain.instalments[k]?.interestDue ?? i.interestDue, dueDate: i.dueDate, openingPrincipal: i.openingPrincipal, principalDue: i.principalDue, interestDue: i.interestDue, feesDue: i.feesDue, totalDue: i.totalDue, closingPrincipal: i.closingPrincipal, rate: i.rate, flags: i.flags })) },
      },
    };
  } catch (e) {
    return { ok: false, error: (e as Error).message, at: Date.now() };
  }
}

export async function createAgreementAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const terms = JSON.parse(str(fd, "terms") || "{}");
    const r = await createAgreement(db, actor, { investorId: str(fd, "investorId"), entityId: str(fd, "entityId"), purpose: optStr(fd, "purpose"), terms, submit: actor.role === "admin" });
    const base = actor.role === "admin" ? "/admin" : "/coordinator";
    return { message: actor.role === "admin" ? `Agreement ${r.code} submitted for approval.` : `Draft agreement ${r.code} saved for admin review.`, data: { redirect: `${base}/agreements/${r.id}` } };
  });
}

export async function updateDraftAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await updateDraftTerms(db, actor, str(fd, "agreementId"), JSON.parse(str(fd, "terms") || "{}"), optStr(fd, "purpose"));
    return "Draft updated.";
  });
}

export async function submitAgreementAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const r = await submitAgreement(db, actor, str(fd, "agreementId"), str(fd, "reason") || "Submitted for approval");
    return `Submitted for approval (${r.code}).`;
  });
}

export async function acceptAgreementAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await acceptAgreement(db, actor, str(fd, "agreementId"), str(fd, "confirm"));
    return "Thank you — your acceptance has been recorded with a checksum of the terms.";
  });
}

export async function markSignedAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await markSigned(db, actor, str(fd, "agreementId"), str(fd, "reason") || "Signed copy received");
    return "Marked as signed; awaiting funding.";
  });
}

export async function cancelAgreementAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await cancelAgreement(db, actor, str(fd, "agreementId"), str(fd, "reason") || "Cancelled");
    return "Agreement cancelled.";
  });
}

export async function amendAgreementAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const r = await requestAmendment(db, actor, str(fd, "agreementId"), {
      changeKind: str(fd, "changeKind") as "amendment",
      effectiveFrom: str(fd, "effectiveFrom"),
      terms: JSON.parse(str(fd, "terms") || "{}"),
      reason: str(fd, "reason"),
    });
    return `Amendment submitted for approval (${r.code}). Posted history is unchanged until it is approved.`;
  });
}

// ─────────── Money movements ───────────

export async function disbursementAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const r = await recordDisbursement(db, actor, {
      agreementId: str(fd, "agreementId"),
      trancheRef: str(fd, "trancheRef") || "T1",
      grossAmount: str(fd, "grossAmount").replace(/,/g, ""),
      valueDate: str(fd, "valueDate"),
      bankReference: str(fd, "bankReference"),
      additional: fd.get("additional") === "on",
      reason: str(fd, "reason") || "Capital receipt",
    });
    return `Capital receipt recorded and sent for verification (${r.approval.code}).`;
  });
}

export async function paymentPreviewAction(_: ActionState, fd: FormData): Promise<ActionState> {
  return act(
    async ({ db }) => {
      const cash = str(fd, "cashAmount").replace(/,/g, "") || "0";
      const tds = str(fd, "tdsAmount").replace(/,/g, "") || "0";
      const gross = (Number(cash) + Number(tds)).toFixed(2);
      const p = await previewAllocation(db, str(fd, "agreementId"), gross, tds, str(fd, "paymentDate") || today(), (str(fd, "excessTreatment") || "advance") as "advance");
      return { data: { preview: p } };
    },
    { transaction: false },
  );
}

export async function recordPaymentAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const r = await recordPayment(db, actor, {
      agreementId: str(fd, "agreementId"),
      paymentDate: str(fd, "paymentDate"),
      cashAmount: str(fd, "cashAmount").replace(/,/g, ""),
      tdsAmount: (str(fd, "tdsAmount") || "0").replace(/,/g, ""),
      method: str(fd, "method") as "neft",
      utr: str(fd, "utr"),
      proofDocumentId: optStr(fd, "proofDocumentId"),
      notes: optStr(fd, "notes"),
      excessTreatment: (str(fd, "excessTreatment") || "advance") as "advance",
    });
    return { message: `Payment ${r.payment.code} submitted for checker verification (${r.approval.code}).`, data: { redirect: actor.role === "admin" ? "/admin/repayments" : `/coordinator/agreements/${r.payment.agreementId}` } };
  });
}

export async function decideAction(_: ActionState, fd: FormData) {
  return act(
    async ({ root, actor }) => {
      const decision = str(fd, "decision") as "approve" | "reject";
      const r = await decideApproval(root, actor, str(fd, "requestId"), decision, str(fd, "comment"));
      return r.status === "applied" ? `${r.code} approved and applied.` : r.status === "rejected" ? `${r.code} rejected.` : `${r.code}: approval recorded (${r.approvalsCount}/${r.requiredApprovals}). Another checker is required.`;
    },
    { transaction: false },
  );
}

export async function cancelApprovalAction(_: ActionState, fd: FormData) {
  return act(
    async ({ root, actor }) => {
      await cancelApproval(root, actor, str(fd, "requestId"), str(fd, "reason") || "Withdrawn by maker");
      return "Request withdrawn.";
    },
    { transaction: false },
  );
}

export async function waiverAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const r = await requestWaiver(db, actor, { agreementId: str(fd, "agreementId"), component: str(fd, "component") as "interest", amount: str(fd, "amount").replace(/,/g, ""), effectiveDate: str(fd, "effectiveDate") || today(), reason: str(fd, "reason") });
    return `Waiver submitted for approval (${r.code}).`;
  });
}

export async function adjustmentAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const ls = lines(str(fd, "lines")).map((l) => {
      const [account, debit, credit, memo] = l.split(",").map((x) => x.trim());
      return { account: account as "1000", debit: debit || "0", credit: credit || "0", memo };
    });
    const r = await requestAdjustment(db, actor, { agreementId: str(fd, "agreementId"), effectiveDate: str(fd, "effectiveDate"), reason: str(fd, "reason"), lines: ls });
    return `Adjustment submitted for approval (${r.code}); it requires ${r.requiredApprovals} checker(s).`;
  });
}

export async function reversalAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const r = await requestReversal(db, actor, str(fd, "entryId"), str(fd, "reason"));
    return `Reversal submitted for approval (${r.code}).`;
  });
}

export async function capitalisationAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const r = await requestCapitalisation(db, actor, str(fd, "agreementId"), str(fd, "amount").replace(/,/g, ""), str(fd, "effectiveDate") || today(), str(fd, "reason"));
    return `Capitalisation submitted for approval (${r.code}).`;
  });
}

export async function settlementAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const r = await requestSettlement(db, actor, str(fd, "agreementId"), str(fd, "reason") || "Final settlement");
    return `Final settlement submitted for approval (${r.code}).`;
  });
}

// ─────────── Reconciliation & jobs ───────────

export async function importStatementAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const file = fd.get("file");
    if (!(file instanceof File) || !file.size) throw invalid("Choose a CSV file.");
    if (file.size > 2_000_000) throw invalid("Files are limited to 2 MB.");
    const r = await importBankStatement(db, actor, { entityId: str(fd, "entityId"), filename: file.name, csv: await file.text() });
    return { message: `Imported ${r.accepted} rows, auto-matched ${r.matched}. ${r.rejected.length} row(s) rejected${r.rejected.length ? `: ${r.rejected.slice(0, 5).map((x) => `row ${x.rowNo} (${x.errors.join("; ")})`).join(", ")}` : ""}.` };
  });
}

export async function manualMatchAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await manualMatch(db, actor, str(fd, "itemId"), fd.getAll("paymentIds").map(String).filter(Boolean), str(fd, "note") || "Manual match");
    return "Match recorded.";
  });
}

export async function ignoreItemAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await ignoreItem(db, actor, str(fd, "itemId"), str(fd, "note"));
    return "Line excluded from reconciliation.";
  });
}

export async function runJobAction(_: ActionState, fd: FormData) {
  return act(
    async ({ root, actor }) => {
      requirePermission(actor, "jobs.run");
      const job = str(fd, "job");
      const date = str(fd, "businessDate") || today();
      await audit(root, actor, { action: "job.manual_run", targetType: "job", targetId: job, reason: str(fd, "reason") || "Manual rerun", changes: { businessDate: date } });
      const r = job === "dispatch" ? await runDispatchJob(root, { triggeredBy: `manual:${actor.userId}` }) : await runDailyJob(root, date, { triggeredBy: `manual:${actor.userId}`, force: fd.get("force") === "on" });
      if (r.skipped) return `Skipped: ${"reason" in r ? r.reason : ""}.`;
      return "error" in r && r.error ? `Run finished with errors: ${r.error}` : `Run complete (${r.processed} processed).`;
    },
    { transaction: false },
  );
}

// ─────────── Settings ───────────

export async function entityAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    requirePermission(actor, "settings.manage");
    const [e] = await db.insert(businessEntities).values({ code: str(fd, "code").toUpperCase(), name: str(fd, "name"), kind: str(fd, "kind") || "company", baseCurrency: str(fd, "baseCurrency") || "INR", registrationNo: optStr(fd, "registrationNo") }).returning();
    await audit(db, actor, { action: "entity.created", targetType: "entity", targetId: e.id, changes: { after: e } });
    return `Entity ${e.code} created.`;
  });
}

export async function policyAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    requirePermission(actor, "settings.manage");
    if (str(fd, "op") === "toggle") {
      const id = str(fd, "policyId");
      await db.update(approvalPolicies).set({ active: sql`not ${approvalPolicies.active}` }).where(eq(approvalPolicies.id, id));
      await audit(db, actor, { action: "approval_policy.toggled", targetType: "approval_policy", targetId: id });
      return "Policy updated.";
    }
    const req = Number(str(fd, "requiredApprovals"));
    if (!(req >= 1 && req <= 5)) throw invalid("Required approvals must be 1–5.");
    const [p] = await db.insert(approvalPolicies).values({ action: str(fd, "action"), entityId: optStr(fd, "entityId"), minAmount: str(fd, "minAmount") || "0", requiredApprovals: req }).returning();
    await audit(db, actor, { action: "approval_policy.created", targetType: "approval_policy", targetId: p.id, changes: { after: p } });
    return "Approval threshold added.";
  });
}

export async function holidayAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    requirePermission(actor, "settings.manage");
    await db.insert(holidays).values({ date: str(fd, "date"), name: str(fd, "name"), calendar: str(fd, "calendar") || "IN" }).onConflictDoNothing();
    await audit(db, actor, { action: "holiday.added", targetType: "holiday", targetId: str(fd, "date") });
    return "Holiday added. Business-day rules apply to schedules generated from now on.";
  });
}

export async function benchmarkAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    requirePermission(actor, "settings.manage");
    const pct = Number(str(fd, "ratePct"));
    if (!(pct >= -5 && pct <= 100)) throw invalid("Enter the benchmark rate as a percentage.");
    await db.insert(benchmarkRates).values({ benchmark: str(fd, "benchmark").toUpperCase(), effectiveFrom: str(fd, "effectiveFrom"), rate: (pct / 100).toFixed(10), source: optStr(fd, "source"), createdBy: actor.userId });
    await audit(db, actor, { action: "benchmark.recorded", targetType: "benchmark", targetId: str(fd, "benchmark"), changes: { ratePct: pct, effectiveFrom: str(fd, "effectiveFrom") } });
    return "Benchmark rate recorded. Apply it to floating-rate agreements via a rate revision amendment.";
  });
}

export async function treasuryAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    requirePermission(actor, "settings.manage");
    const value = { amount: str(fd, "amount").replace(/,/g, ""), currency: str(fd, "currency") || "INR", asOf: str(fd, "asOf") || today(), source: str(fd, "source") || "Manual entry" };
    if (!/^\d+(\.\d{1,2})?$/.test(value.amount)) throw invalid("Enter a valid amount.");
    await db.insert(settings).values({ key: "treasury.cash", value, updatedBy: actor.userId }).onConflictDoUpdate({ target: settings.key, set: { value, updatedBy: actor.userId, updatedAt: new Date() } });
    await audit(db, actor, { action: "treasury.cash_updated", targetType: "setting", targetId: "treasury.cash", changes: { after: value } });
    return `Cash position ${formatMoney(value.amount, value.currency)} recorded as of ${value.asOf}.`;
  });
}

// ─────────── Communication, tasks, documents ───────────

export async function createThreadAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await createThread(db, actor, { investorId: str(fd, "investorId"), kind: (str(fd, "kind") || "message") as "message", subject: str(fd, "subject"), body: str(fd, "body"), meetingAt: optStr(fd, "meetingAt") });
    return "Message sent.";
  });
}

export async function postMessageAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await postMessage(db, actor, str(fd, "threadId"), str(fd, "body"), fd.get("internal") === "on");
    return "Sent.";
  });
}

export async function closeThreadAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await closeThread(db, actor, str(fd, "threadId"));
    return "Conversation updated.";
  });
}

export async function createTicketAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const t = await createTicket(db, actor, { investorId: str(fd, "investorId"), category: str(fd, "category") as "other", priority: (str(fd, "priority") || "normal") as "normal", subject: str(fd, "subject"), body: str(fd, "body") });
    return `Ticket ${t.code} created. We will respond within the service level for its priority.`;
  });
}

export async function replyTicketAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await replyTicket(db, actor, str(fd, "ticketId"), str(fd, "body"), fd.get("internal") === "on");
    return "Reply added.";
  });
}

export async function updateTicketAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await updateTicket(db, actor, str(fd, "ticketId"), { status: optStr(fd, "status") ?? undefined, priority: optStr(fd, "priority") ?? undefined, escalate: fd.get("escalate") === "on", ...(fd.has("assignedTo") ? { assignedTo: optStr(fd, "assignedTo") } : {}) });
    return "Ticket updated.";
  });
}

export async function createTaskAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await createTask(db, actor, { title: str(fd, "title"), detail: optStr(fd, "detail"), kind: (str(fd, "kind") || "task") as "task", investorId: optStr(fd, "investorId"), ownerId: optStr(fd, "ownerId"), dueDate: optStr(fd, "dueDate") });
    return "Task created.";
  });
}

export async function taskStatusAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await setTaskStatus(db, actor, str(fd, "taskId"), str(fd, "status") as "done");
    return "Task updated.";
  });
}

export async function archiveDocumentAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await archiveDocument(db, actor, str(fd, "documentId"), str(fd, "reason") || "Archived");
    return "Document archived.";
  });
}

// ─────────── Profile ───────────

export async function changePasswordAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    if (str(fd, "next") !== str(fd, "confirm")) throw invalid("New passwords do not match.");
    await changePassword(db, actor, str(fd, "current"), str(fd, "next"));
    return "Password changed. Other sessions were signed out.";
  });
}

export async function revokeSessionAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await revokeSession(db, actor, str(fd, "sessionId"));
    return "Session revoked.";
  });
}

export async function disableMfaAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    await disableMfa(db, actor, str(fd, "code"));
    return "Two-step verification disabled.";
  });
}

export async function notificationPrefAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const eventType = str(fd, "eventType");
    for (const ch of ["in_app", "email", "whatsapp", "sms"]) {
      const enabled = fd.get(`ch_${ch}`) === "on";
      await db
        .insert(notificationPreferences)
        .values({ userId: actor.userId, eventType, channel: ch, enabled })
        .onConflictDoUpdate({ target: [notificationPreferences.userId, notificationPreferences.eventType, notificationPreferences.channel], set: { enabled } });
    }
    return "Preferences saved.";
  });
}

export async function markReadAction(): Promise<ActionState> {
  return act(async ({ db, actor }) => {
    await markAllRead(db, actor.userId);
    return "All caught up.";
  });
}

export async function saveViewAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const { savedViews } = await import("@/db/schema");
    await db.insert(savedViews).values({ userId: actor.userId, page: str(fd, "page"), name: str(fd, "name") || "Saved view", query: str(fd, "query") });
    return "View saved.";
  });
}

export async function updateProfileAction(_: ActionState, fd: FormData) {
  return act(async ({ db, actor }) => {
    const phone = optStr(fd, "phone");
    if (phone && !/^\+?[\d\s-]{7,20}$/.test(phone)) throw invalid("Enter a valid phone number.");
    await db.update(users).set({ phone, updatedAt: new Date() }).where(eq(users.id, actor.userId));
    await audit(db, actor, { action: "user.profile_updated", targetType: "user", targetId: actor.userId, changes: { phone: phone ? "updated" : "removed" } });
    return "Profile updated.";
  });
}

