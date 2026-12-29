/** Registers apply/reject handlers for every approval action. */
import { and, eq } from "drizzle-orm";
import { agreementVersions, fundingAgreements, investors } from "@/db/schema";
import { assertVersion, registerHandler } from "./approvals";
import { applyAgreementApproval, applyAmendment, transition } from "./agreements";
import {
  applyAdjustment,
  applyCapitalisation,
  applyDisbursement,
  applyPaymentPosting,
  applyReversal,
  applySettlement,
  applyWaiver,
  rejectPayment,
} from "./payments";
import { disbursements } from "@/db/schema";
import { emit } from "./notifications";
import { audit } from "./audit";
import { invalidState } from "./errors";

registerHandler("investor_activate", {
  async apply(tx, req, checker) {
    const [inv] = await tx.select().from(investors).where(eq(investors.id, req.targetId!)).for("update");
    if (!inv) throw invalidState("Investor no longer exists.");
    assertVersion(inv.version, req.targetVersion, "Investor");
    await tx.update(investors).set({ status: "active", version: inv.version + 1, updatedAt: new Date() }).where(eq(investors.id, inv.id));
    await emit(tx, "investor.onboarded", inv.id, {
      investorId: inv.id,
      audience: ["coordinators"],
      title: `Investor onboarded: ${inv.legalName}`,
      body: `${inv.code} ${inv.legalName} was approved by ${checker.name}.`,
      link: `/coordinator/investors/${inv.id}`,
    });
  },
  async reject(tx, req) {
    await tx.update(investors).set({ status: "draft" }).where(and(eq(investors.id, req.targetId!), eq(investors.status, "pending_approval")));
  },
});

registerHandler("bank_details_change", {
  async apply(tx, req, checker) {
    const [inv] = await tx.select().from(investors).where(eq(investors.id, req.targetId!)).for("update");
    assertVersion(inv.version, req.targetVersion, "Investor");
    const after = req.after as { bankName: string; bankIfsc: string; bankAccountEnc: string; bankAccountMasked: string };
    await tx
      .update(investors)
      .set({ bankName: after.bankName, bankIfsc: after.bankIfsc, bankAccountEnc: after.bankAccountEnc, bankAccountLast4: after.bankAccountMasked.slice(-4), version: inv.version + 1, updatedAt: new Date() })
      .where(eq(investors.id, inv.id));
    await audit(tx, checker, { action: "investor.bank_details_changed", targetType: "investor", targetId: inv.id, investorId: inv.id, approvalRequestId: req.id, changes: { before: req.before, after: { bankName: after.bankName, bankIfsc: after.bankIfsc, bankAccountMasked: after.bankAccountMasked } } });
  },
});

registerHandler("agreement_create", {
  async apply(tx, req, checker) {
    const [a] = await tx.select().from(fundingAgreements).where(eq(fundingAgreements.id, req.targetId!)).for("update");
    assertVersion(a.version, req.targetVersion, "Agreement");
    if (a.status !== "pending_approval") throw invalidState("Agreement is not pending approval.");
    await applyAgreementApproval(tx, a.id, (req.after as { versionId: string }).versionId, checker);
  },
  async reject(tx, req, checker) {
    const versionId = (req.after as { versionId: string }).versionId;
    await tx.update(agreementVersions).set({ status: "draft" }).where(eq(agreementVersions.id, versionId));
    const [a] = await tx.select().from(fundingAgreements).where(eq(fundingAgreements.id, req.targetId!));
    if (a?.status === "pending_approval") await transition(tx, a.id, "draft", "Returned by checker", checker);
  },
});

registerHandler("agreement_amend", {
  async apply(tx, req, checker) {
    const [a] = await tx.select().from(fundingAgreements).where(eq(fundingAgreements.id, req.targetId!)).for("update");
    assertVersion(a.version, req.targetVersion, "Agreement");
    const after = req.after as { versionId: string; effectiveFrom: string; changeKind: string };
    await applyAmendment(tx, a.id, after.versionId, after.effectiveFrom, after.changeKind, checker);
  },
  async reject(tx, req) {
    await tx.update(agreementVersions).set({ status: "rejected" }).where(eq(agreementVersions.id, (req.after as { versionId: string }).versionId));
  },
});

registerHandler("disbursement_post", {
  apply: applyDisbursement,
  async reject(tx, req) {
    await tx.update(disbursements).set({ status: "rejected" }).where(and(eq(disbursements.id, req.targetId!), eq(disbursements.status, "pending_approval")));
  },
});
registerHandler("payment_post", { apply: applyPaymentPosting, reject: rejectPayment });
registerHandler("waiver", { apply: applyWaiver });
registerHandler("adjustment", { apply: applyAdjustment });
registerHandler("reversal", { apply: applyReversal });
registerHandler("capitalisation", { apply: applyCapitalisation });
registerHandler("settlement", {
  async apply(tx, req, checker) {
    await tx.select().from(fundingAgreements).where(eq(fundingAgreements.id, req.targetId!)).for("update");
    await applySettlement(tx, req, checker); // balances are re-verified at apply time
  },
});
