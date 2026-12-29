import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { actor, baseTerms, makeTestDb, mkUser } from "./helpers";
import type { DB } from "@/db/client";
import { fundingAgreements, journalLines, scheduleInstalments, auditLogs, payments } from "@/db/schema";
import { assignCoordinator, createInvestor, getInvestor, listInvestors } from "@/server/investors";
import { acceptAgreement, createAgreement, getAgreement, listAgreements } from "@/server/agreements";
import { decideApproval, listApprovals } from "@/server/approvals";
import { recordDisbursement, recordPayment, requestReversal, requestWaiver } from "@/server/payments";
import { agreementBalances, trialBalance, unbalancedEntries } from "@/server/ledger";
import { runDailyJob } from "@/server/jobs";
import { verifyAuditChain } from "@/server/audit";
import { acceptInvite, inviteUser, login, resolveSession } from "@/server/auth";
import { processOutbox } from "@/server/notifications";
import { dec, sum } from "@/domain/money";

let db: DB;
let close: () => Promise<void>;
const ctx: Record<string, string> = {};

beforeAll(async () => {
  const t = await makeTestDb();
  db = t.db;
  close = t.close;
  ctx.entity = t.entity.id;
  ctx.entity2 = t.entity2.id;
  ctx.a1 = (await mkUser(db, "admin", "Asha Admin")).id;
  ctx.a2 = (await mkUser(db, "admin", "Bharat Checker")).id;
  ctx.a3 = (await mkUser(db, "admin", "Chitra Checker")).id;
  ctx.c1 = (await mkUser(db, "coordinator", "Dev Coordinator")).id;
  ctx.c2 = (await mkUser(db, "coordinator", "Esha Coordinator")).id;
});
afterAll(async () => close?.());

describe("phase 1: onboarding, invites, assignments", () => {
  it("admin creates investors directly; coordinator drafts need approval", async () => {
    const A1 = await actor(db, ctx.a1);
    const i1 = await createInvestor(db, A1, { kind: "individual", legalName: "Fictional Investor One", email: "one@example.test", bankAccount: "123456789012", bankIfsc: "HDFC0001234", entityIds: [ctx.entity] });
    const i2 = await createInvestor(db, A1, { kind: "corporate", legalName: "Fictional Holdings LLP", organisation: "Fictional Holdings", email: "two@example.test", entityIds: [ctx.entity] });
    expect(i1.status).toBe("active");
    expect(i1.bankAccountEnc).toMatch(/^enc:v1:/);
    expect(i1.bankAccountLast4).toBe("9012");
    ctx.i1 = i1.id;
    ctx.i2 = i2.id;
    await assignCoordinator(db, A1, { investorId: i1.id, coordinatorId: ctx.c1, role: "primary", effectiveFrom: "2025-01-01", reason: "Initial" });

    const C1 = await actor(db, ctx.c1);
    const draft = await createInvestor(db, C1, { kind: "individual", legalName: "Drafted Investor", email: "draft@example.test" });
    expect(draft.status).toBe("pending_approval");
    const pending = (await listApprovals(db, await actor(db, ctx.a2), { status: "pending" })).find((x) => x.r.targetId === draft.id)!;
    await expect(decideApproval(db, C1, pending.r.id, "approve", "")).rejects.toThrow();
    await decideApproval(db, await actor(db, ctx.a2), pending.r.id, "approve", "KYC verified");
    const inv = await getInvestor(db, await actor(db, ctx.a1), draft.id);
    expect(inv.status).toBe("active");
  });

  it("invite → accept → login → session", async () => {
    const A1 = await actor(db, ctx.a1);
    const { userId, inviteUrl } = await inviteUser(db, A1, { email: "investor.one@example.test", name: "Investor One", role: "user", investorId: ctx.i1, membershipRole: "owner" });
    const token = inviteUrl.split("/invite/")[1];
    await expect(acceptInvite(db, token, "weak")).rejects.toThrow(/Password must contain/);
    await acceptInvite(db, token, "Strong-Passw0rd!!");
    await expect(acceptInvite(db, token, "Strong-Passw0rd!!")).rejects.toThrow(/invalid or has expired/);
    const res = await login(db, "Investor.One@example.test", "Strong-Passw0rd!!", "127.0.0.1", "vitest");
    expect(res.mfaPending).toBe(false);
    const s = await resolveSession(db, res.token);
    expect(s?.userId).toBe(userId);
    ctx.u1 = userId;
    await expect(login(db, "investor.one@example.test", "wrong-password", "127.0.0.1", "vitest")).rejects.toThrow();
    const { userId: u2, inviteUrl: url2 } = await inviteUser(db, A1, { email: "investor.two@example.test", name: "Investor Two", role: "user", investorId: ctx.i2 });
    await acceptInvite(db, url2.split("/invite/")[1], "Strong-Passw0rd!!");
    ctx.u2 = u2;
  });

  it("admins must enrol MFA", async () => {
    const A1 = await actor(db, ctx.a1);
    const { inviteUrl } = await inviteUser(db, A1, { email: "new.admin@example.test", name: "New Admin", role: "admin" });
    await acceptInvite(db, inviteUrl.split("/invite/")[1], "Strong-Passw0rd!!");
    const res = await login(db, "new.admin@example.test", "Strong-Passw0rd!!", null, null);
    expect(res.mfaEnrollRequired).toBe(true);
  });
});

describe("phase 2–3: agreement, receipt, accrual, repayment", () => {
  it("agreement requires a different checker and investor acceptance", async () => {
    const A1 = await actor(db, ctx.a1);
    const agr = await createAgreement(db, A1, { investorId: ctx.i1, entityId: ctx.entity, purpose: "Working capital", terms: baseTerms() });
    ctx.ag1 = agr.id;
    const req = (await listApprovals(db, await actor(db, ctx.a2), { status: "pending" })).find((x) => x.r.targetId === agr.id)!;
    await expect(decideApproval(db, A1, req.r.id, "approve", "")).rejects.toThrow(/own request/);
    await decideApproval(db, await actor(db, ctx.a2), req.r.id, "approve", "Terms checked");
    const detail = await getAgreement(db, A1, agr.id);
    expect(detail.agreement.status).toBe("pending_acceptance");
    expect(detail.instalments).toHaveLength(4);
    // investor user sees it only after approval, and accepts
    const U1 = await actor(db, ctx.u1);
    await acceptAgreement(db, U1, agr.id, "I ACCEPT");
    const [a] = await db.select().from(fundingAgreements).where(eq(fundingAgreements.id, agr.id));
    expect(a.status).toBe("funding_pending");
  });

  it("capital receipt posts a balanced journal and activates the agreement", async () => {
    const A1 = await actor(db, ctx.a1);
    const { approval } = await recordDisbursement(db, A1, { agreementId: ctx.ag1, trancheRef: "T1", grossAmount: "1000000", valueDate: "2026-01-01", bankReference: "UTRCAP0001" });
    await decideApproval(db, await actor(db, ctx.a2), approval.id, "approve", "Bank statement matched");
    const bal = await agreementBalances(db, ctx.ag1);
    expect(bal.principal).toBe("1000000.00");
    const [a] = await db.select().from(fundingAgreements).where(eq(fundingAgreements.id, ctx.ag1));
    expect(a.status).toBe("active");
  });

  it("daily job accrues interest idempotently (ACT/365)", async () => {
    const r1 = await runDailyJob(db, "2026-04-01", { triggeredBy: "test" });
    expect(r1.skipped).toBe(false);
    const bal = await agreementBalances(db, ctx.ag1);
    // 90 days (Jan 1 – Mar 31) × 12% on 10 lakh
    expect(bal.interestPayable).toBe(dec(1000000).times(0.12).times(90).div(365).toFixed(2));
    const again = await runDailyJob(db, "2026-04-01", { triggeredBy: "test" });
    expect(again.skipped).toBe(true);
    const forced = await runDailyJob(db, "2026-04-01", { triggeredBy: "test", force: true });
    expect(forced.skipped).toBe(false);
    expect((await agreementBalances(db, ctx.ag1)).interestPayable).toBe(bal.interestPayable);
  });

  it("coordinator submits a repayment with TDS; checker posts it with allocation", async () => {
    const C1 = await actor(db, ctx.c1);
    const due = dec(1000000).times(0.12).times(90).div(365).toDecimalPlaces(2);
    const tds = due.times(0.1).toDecimalPlaces(2);
    const { approval, preview } = await recordPayment(db, C1, { agreementId: ctx.ag1, paymentDate: "2026-04-01", cashAmount: due.minus(tds).toFixed(2), tdsAmount: tds.toFixed(2), method: "neft", utr: "UTRPAY0001" });
    expect(preview.totals.interest).toBe(due.toFixed(2));
    await expect(recordPayment(db, C1, { agreementId: ctx.ag1, paymentDate: "2026-04-01", cashAmount: "10", method: "neft", utr: "UTRPAY0001" })).rejects.toThrow(/already exists/);
    await expect(decideApproval(db, C1, approval.id, "approve", "")).rejects.toThrow();
    await decideApproval(db, await actor(db, ctx.a2), approval.id, "approve", "Verified against bank");
    const bal = await agreementBalances(db, ctx.ag1);
    expect(bal.interestPayable).toBe("0.00");
    const inst = await db.select().from(scheduleInstalments).where(eq(scheduleInstalments.agreementId, ctx.ag1));
    const first = inst.sort((a, b) => a.seq - b.seq)[0];
    expect(first.status).toBe("paid");
  });

  it("waiver needs approval; reversal restores balances", async () => {
    await runDailyJob(db, "2026-05-01", { triggeredBy: "test" });
    const A1 = await actor(db, ctx.a1);
    const before = await agreementBalances(db, ctx.ag1);
    const w = await requestWaiver(db, A1, { agreementId: ctx.ag1, component: "interest", amount: "100.00", effectiveDate: "2026-04-30", reason: "Goodwill waiver" });
    await decideApproval(db, await actor(db, ctx.a3), w.id, "approve", "ok");
    const after = await agreementBalances(db, ctx.ag1);
    expect(dec(before.interestPayable).minus(after.interestPayable).toFixed(2)).toBe("100.00");
    const [p] = await db.select().from(payments).where(eq(payments.utr, "UTRPAY0001"));
    const rev = await requestReversal(db, A1, p.journalEntryId!, "Posted to wrong agreement (test)");
    await decideApproval(db, await actor(db, ctx.a2), rev.id, "approve", "ok");
    const [p2] = await db.select().from(payments).where(eq(payments.id, p.id));
    expect(p2.status).toBe("reversed");
    const restored = await agreementBalances(db, ctx.ag1);
    expect(dec(restored.interestPayable).gt(after.interestPayable)).toBe(true);
  });
});

describe("ledger integrity", () => {
  it("every journal balances and trial balance nets to zero", async () => {
    expect(await unbalancedEntries(db)).toEqual([]);
    const tb = await trialBalance(db);
    expect(sum(tb.map((r) => r.debit)).toFixed(2)).toBe(sum(tb.map((r) => r.credit)).toFixed(2));
  });
  it("posted lines cannot be edited or deleted", async () => {
    await expect(db.update(journalLines).set({ memo: "tamper" })).rejects.toThrow();
    await expect(db.delete(journalLines)).rejects.toThrow();
  });
  it("unbalanced inserts are rejected by the database", async () => {
    await expect(
      db.transaction(async (tx) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const r: any = await tx.execute(sql`insert into journal_entries (posting_key, entity_id, currency, category, effective_date, posting_date, description)
          values ('bad', ${ctx.entity}, 'INR', 'adjustment', '2026-01-01', '2026-01-01', 'bad') returning id`);
        const id = r.rows[0].id as string;
        await tx.execute(sql`insert into journal_lines (entry_id, account_code, currency, debit, credit, entity_id) values (${id}, '1000', 'INR', 10, 0, ${ctx.entity})`);
        await tx.execute(sql`insert into journal_lines (entry_id, account_code, currency, debit, credit, entity_id) values (${id}, '2000', 'INR', 0, 9, ${ctx.entity})`);
      }),
    ).rejects.toThrow();
  });
  it("audit chain is intact and tamper-proof", async () => {
    const v = await verifyAuditChain(db);
    expect(v.ok).toBe(true);
    expect(v.checked).toBeGreaterThan(10);
    await expect(db.update(auditLogs).set({ action: "x" })).rejects.toThrow();
  });
  it("outbox fans out notifications once", async () => {
    const r = await processOutbox(db, 500);
    expect(r.failed).toBe(0);
    const again = await processOutbox(db, 500);
    expect(again.processed).toBe(0);
  });
});

describe("RBAC and data isolation", () => {
  it("users see only their own investor and approved agreements", async () => {
    const U1 = await actor(db, ctx.u1);
    const U2 = await actor(db, ctx.u2);
    expect((await listInvestors(db, U1)).rows.map((r) => r.id)).toEqual([ctx.i1]);
    expect((await listAgreements(db, U2)).rows).toHaveLength(0);
    await expect(getAgreement(db, U2, ctx.ag1)).rejects.toThrow(/not found/);
    await expect(getInvestor(db, U2, ctx.i1)).rejects.toThrow(/not found/);
    const mine = await getInvestor(db, U1, ctx.i1);
    expect(mine.notes).toEqual([]);
    expect((mine as Record<string, unknown>).bankAccountEnc).toBeUndefined();
  });

  it("users cannot record payments or approve", async () => {
    const U1 = await actor(db, ctx.u1);
    await expect(recordPayment(db, U1, { agreementId: ctx.ag1, paymentDate: "2026-04-01", cashAmount: "10", method: "neft", utr: "X1234" })).rejects.toThrow();
  });

  it("coordinators see only assigned investors; reassignment revokes immediately", async () => {
    const C2 = await actor(db, ctx.c2);
    await expect(getInvestor(db, C2, ctx.i1)).rejects.toThrow(/not found/);
    expect((await listAgreements(db, C2)).rows).toHaveLength(0);
    await assignCoordinator(db, await actor(db, ctx.a1), { investorId: ctx.i1, coordinatorId: ctx.c2, role: "primary", effectiveFrom: "2026-01-01", reason: "Portfolio rebalance" });
    const C1 = await actor(db, ctx.c1);
    await expect(getInvestor(db, C1, ctx.i1)).rejects.toThrow(/not found/);
    await expect(getAgreement(db, C1, ctx.ag1)).rejects.toThrow(/not found/);
    const C2b = await actor(db, ctx.c2);
    expect((await getInvestor(db, C2b, ctx.i1)).id).toBe(ctx.i1);
  });

  it("entity-restricted admins cannot see other entities", async () => {
    const restricted = await mkUser(db, "admin", "Restricted Admin", { allEntities: false });
    const R = await actor(db, restricted.id);
    expect((await listAgreements(db, R)).rows).toHaveLength(0);
    await expect(getAgreement(db, R, ctx.ag1)).rejects.toThrow(/not found/);
  });
});
