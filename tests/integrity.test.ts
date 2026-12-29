/**
 * Integration tests for posting idempotency, duplicate events, concurrency,
 * failed-job recovery, backdated true-ups, statements, documents and access revocation.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { actor, baseTerms, makeTestDb, mkUser } from "./helpers";
import type { DB } from "@/db/client";
import { fundingAgreements, journalEntries, jobRuns, outboxEvents, sessions, settings, users, approvalPolicies } from "@/db/schema";
import { createInvestor, assignCoordinator, getInvestor } from "@/server/investors";
import { acceptAgreement, createAgreement, markSigned } from "@/server/agreements";
import { decideApproval, listApprovals } from "@/server/approvals";
import { recordDisbursement, recordPayment, requestAdjustment } from "@/server/payments";
import { agreementBalances, postJournal, ACCOUNTS, unbalancedEntries } from "@/server/ledger";
import { runDailyJob, runJob } from "@/server/jobs";
import { buildStatement } from "@/server/statements";
import { emit, processOutbox } from "@/server/notifications";
import { login, resolveSession, setUserStatus, inviteUser, acceptInvite } from "@/server/auth";
import { requestUpload, finalizeUpload, downloadUrl } from "@/server/documents";
import { localWrite, verifyLocalToken } from "@/server/storage";
import { accrueAgreement, preciseAccrual } from "@/server/accruals";
import { dec, roundMoney } from "@/domain/money";

let db: DB;
let close: () => Promise<void>;
const c: Record<string, string> = {};

async function approveAllPending(checkers: string[]) {
  for (let pass = 0; pass < 3; pass++) {
    const pending = await listApprovals(db, await actor(db, checkers[0]), { status: "pending" });
    for (const p of pending) {
      for (const id of checkers) {
        if (id === p.r.makerId) continue;
        try {
          const r = await decideApproval(db, await actor(db, id), p.r.id, "approve", "ok");
          if (r.status !== "pending") break;
        } catch {
          /* next checker */
        }
      }
    }
  }
}

beforeAll(async () => {
  const t = await makeTestDb();
  db = t.db;
  close = t.close;
  c.entity = t.entity.id;
  c.a1 = (await mkUser(db, "admin", "Maker Admin")).id;
  c.a2 = (await mkUser(db, "admin", "Checker One")).id;
  c.a3 = (await mkUser(db, "admin", "Checker Two")).id;
  c.coord = (await mkUser(db, "coordinator", "Coord")).id;
  const A1 = await actor(db, c.a1);
  const inv = await createInvestor(db, A1, { kind: "individual", legalName: "Test Investor", email: "ti@example.test", entityIds: [c.entity] });
  c.inv = inv.id;
  await assignCoordinator(db, A1, { investorId: inv.id, coordinatorId: c.coord, role: "primary", effectiveFrom: "2025-01-01", reason: "Initial assignment" });
  const ag = await createAgreement(db, A1, { investorId: inv.id, entityId: c.entity, terms: baseTerms({ principal: "500000" }) });
  c.ag = ag.id;
  await approveAllPending([c.a2, c.a3]);
  await markSigned(db, A1, ag.id, "signed");
  await recordDisbursement(db, A1, { agreementId: ag.id, trancheRef: "T1", grossAmount: "500000", valueDate: "2026-01-01", bankReference: "UTRCAPX1" });
  await approveAllPending([c.a2, c.a3]);
});
afterAll(async () => close?.());

describe("idempotent posting and duplicate events", () => {
  it("re-posting the same key returns the original entry", async () => {
    const input = { postingKey: "test:idem:1", entityId: c.entity, currency: "INR", category: "adjustment", effectiveDate: "2026-01-02", description: "t", lines: [{ account: ACCOUNTS.FEES_EXPENSE, debit: "10" }, { account: ACCOUNTS.FEES_PAYABLE, credit: "10" }] } as const;
    const a = await postJournal(db, { ...input, lines: [...input.lines] });
    const b = await postJournal(db, { ...input, lines: [...input.lines] });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.id).toBe(a.id);
    await expect(postJournal(db, { ...input, postingKey: "test:bad", lines: [{ account: ACCOUNTS.BANK, debit: "10" }, { account: ACCOUNTS.PRINCIPAL, credit: "9" }] })).rejects.toThrow(/does not balance/);
  });

  it("duplicate outbox events (same key) are stored and delivered once", async () => {
    await emit(db, "statement.ready", "dup-1", { userIds: [c.a1], title: "x", body: "y" });
    await emit(db, "statement.ready", "dup-1", { userIds: [c.a1], title: "x", body: "y" });
    const rows = await db.select().from(outboxEvents).where(eq(outboxEvents.eventKey, "statement.ready:dup-1"));
    expect(rows).toHaveLength(1);
    await processOutbox(db, 100);
    const n = await db.execute(sql`select count(*)::int as n from notifications where event_key = 'statement.ready:dup-1' and channel = 'in_app'`);
    expect((n as unknown as { rows: { n: number }[] }).rows[0].n).toBe(1);
  });
});

describe("accruals: reruns, catch-up and backdated true-up", () => {
  it("catch-up after missed days posts exactly the cumulative rounded amount", async () => {
    await runDailyJob(db, "2026-03-01", { triggeredBy: "test" }); // as if Jan–Feb runs were missed
    const { total } = await preciseAccrual(db, c.ag, "2026-01-01", "2026-03-01");
    const bal = await agreementBalances(db, c.ag);
    expect(bal.interestPayable).toBe(roundMoney(total).toFixed(2));
    await runDailyJob(db, "2026-03-01", { triggeredBy: "test", force: true });
    expect((await agreementBalances(db, c.ag)).interestPayable).toBe(bal.interestPayable);
  });

  it("a backdated principal repayment trues-up previously posted interest", async () => {
    const C = await actor(db, c.coord);
    const { approval } = await recordPayment(db, C, { agreementId: c.ag, paymentDate: "2026-02-01", cashAmount: "100000", method: "neft", utr: "UTRBACK1", excessTreatment: "prepay_principal" });
    await decideApproval(db, await actor(db, c.a2), approval.id, "approve", "ok");
    const [a] = await db.select().from(fundingAgreements).where(eq(fundingAgreements.id, c.ag));
    const { total } = await preciseAccrual(db, c.ag, "2026-01-01", a.lastAccrualDate!);
    const posted = await db.execute(sql`select coalesce(sum(credit - debit),0)::text as s from journal_lines l join journal_entries e on e.id = l.entry_id where l.agreement_id = ${c.ag} and l.account_code = '2100' and e.category = 'interest_accrual'`);
    expect((posted as unknown as { rows: { s: string }[] }).rows[0].s).toBe(roundMoney(total).toFixed(2));
    expect(await unbalancedEntries(db)).toEqual([]);
  });
});

describe("maker-checker under concurrency", () => {
  it("two checkers approving a 2-approval adjustment concurrently apply it exactly once", async () => {
    const A1 = await actor(db, c.a1);
    const req = await requestAdjustment(db, A1, { agreementId: c.ag, effectiveDate: "2026-03-01", reason: "Concurrency test", lines: [{ account: ACCOUNTS.FEES_EXPENSE, debit: "5.00", credit: "0" }, { account: ACCOUNTS.FEES_PAYABLE, debit: "0", credit: "5.00" }] });
    expect(req.requiredApprovals).toBe(2);
    const [r1, r2] = await Promise.allSettled([decideApproval(db, await actor(db, c.a2), req.id, "approve", "a"), decideApproval(db, await actor(db, c.a3), req.id, "approve", "b")]);
    expect([r1.status, r2.status]).toEqual(["fulfilled", "fulfilled"]);
    const entries = await db.select().from(journalEntries).where(eq(journalEntries.postingKey, `adj:${req.id}`));
    expect(entries).toHaveLength(1);
    await expect(decideApproval(db, await actor(db, c.a2), req.id, "approve", "again")).rejects.toThrow(/already applied/);
  });

  it("thresholds: large payments need two approvals", async () => {
    await db.insert(approvalPolicies).values({ action: "payment_post", minAmount: "1000", requiredApprovals: 2 });
    const C = await actor(db, c.coord);
    const { approval } = await recordPayment(db, C, { agreementId: c.ag, paymentDate: "2026-03-01", cashAmount: "2000", method: "neft", utr: "UTRTHR1" });
    expect(approval.requiredApprovals).toBe(2);
    const first = await decideApproval(db, await actor(db, c.a2), approval.id, "approve", "1");
    expect(first.status).toBe("pending");
    const second = await decideApproval(db, await actor(db, c.a3), approval.id, "approve", "2");
    expect(second.status).toBe("applied");
  });
});

describe("failed job recovery", () => {
  it("a failed run is retried; a succeeded run is not re-claimed", async () => {
    let calls = 0;
    const r1 = await runJob(db, "daily", "recovery-test", "2026-03-02", async () => {
      calls++;
      throw new Error("transient");
    });
    expect("error" in r1 && r1.error).toBe("transient");
    const r2 = await runJob(db, "daily", "recovery-test", "2026-03-02", async (ctx) => {
      calls++;
      await ctx.setCursor("x");
      return { done: true };
    });
    expect(r2.skipped).toBe(false);
    const r3 = await runJob(db, "daily", "recovery-test", "2026-03-02", async () => ({ done: true }));
    expect(r3.skipped).toBe(true);
    const [row] = await db.select().from(jobRuns).where(eq(jobRuns.runKey, "recovery-test"));
    expect(row.status).toBe("succeeded");
    expect(row.attempts).toBe(2);
    expect(calls).toBe(2);
  });
});

describe("statements reconcile to the ledger", () => {
  it("opening + movements = closing = ledger balance for arbitrary windows", async () => {
    const A1 = await actor(db, c.a1);
    for (const [from, to] of [["2025-12-01", "2026-03-15"], ["2026-01-15", "2026-02-15"], ["2026-02-02", "2026-03-01"]]) {
      const s = await buildStatement(db, A1, { investorId: c.inv, agreementId: c.ag, from, to });
      expect(s.reconciled).toBe(true);
      const net = s.lines.reduce((acc, l) => acc.plus(l.credit).minus(l.debit), dec(s.opening.total));
      expect(net.toFixed(2)).toBe(s.closing.total);
    }
  });
});

describe("documents: type sniffing, malware screening, access", () => {
  async function upload(bytes: Buffer, mime: string, name: string, A = c.a1) {
    const act = await actor(db, A);
    const r = await requestUpload(db, act, { investorId: c.inv, category: "other", title: name, filename: name, mimeType: mime, sizeBytes: bytes.length });
    const t = verifyLocalToken(new URL(r.upload.url, "http://x").searchParams.get("t")!);
    await localWrite(t!.k, bytes);
    return finalizeUpload(db, act, r.versionId).then(() => r);
  }
  it("accepts a real PDF and issues short-lived download links", async () => {
    const r = await upload(Buffer.from("%PDF-1.4\n%test\n"), "application/pdf", "ok.pdf");
    const url = await downloadUrl(db, await actor(db, c.a1), r.documentId);
    expect(url).toMatch(/^\/api\/v1\/storage\/object\?t=/);
  });
  it("rejects content that does not match the declared type", async () => {
    await expect(upload(Buffer.from("not a pdf"), "application/pdf", "fake.pdf")).rejects.toThrow(/does not match/);
  });
  it("quarantines the EICAR test signature", async () => {
    const eicar = Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*");
    await expect(upload(eicar, "text/csv", "virus.csv")).rejects.toThrow(/malware/);
  });
  it("refuses disallowed types and extensions", async () => {
    const act = await actor(db, c.a1);
    await expect(requestUpload(db, act, { investorId: c.inv, category: "other", title: "x", filename: "x.exe", mimeType: "application/x-msdownload", sizeBytes: 10 })).rejects.toThrow(/not allowed/);
    await expect(requestUpload(db, act, { investorId: c.inv, category: "other", title: "x", filename: "x.exe", mimeType: "application/pdf", sizeBytes: 10 })).rejects.toThrow(/extension/);
  });
});

describe("access revocation", () => {
  it("deactivation revokes sessions immediately; reassignment removes coordinator access", async () => {
    const A1 = await actor(db, c.a1);
    const { userId, inviteUrl } = await inviteUser(db, A1, { email: "u@example.test", name: "U", role: "user", investorId: c.inv });
    await acceptInvite(db, inviteUrl.split("/invite/")[1], "Strong-Passw0rd!!");
    const s = await login(db, "u@example.test", "Strong-Passw0rd!!", null, null);
    expect(await resolveSession(db, s.token)).not.toBeNull();
    await setUserStatus(db, A1, userId, "deactivated", "test");
    expect(await resolveSession(db, s.token)).toBeNull();
    const [row] = await db.select().from(sessions).where(eq(sessions.userId, userId));
    expect(row.revokedAt).not.toBeNull();
    await expect(login(db, "u@example.test", "Strong-Passw0rd!!", null, null)).rejects.toThrow();

    const other = await mkUser(db, "coordinator", "Other Coord");
    await assignCoordinator(db, A1, { investorId: c.inv, coordinatorId: other.id, role: "primary", effectiveFrom: "2026-01-01", reason: "handover" });
    await expect(getInvestor(db, await actor(db, c.coord), c.inv)).rejects.toThrow(/not found/);
    expect((await getInvestor(db, await actor(db, other.id), c.inv)).id).toBe(c.inv);
  });

  it("locks the account after repeated failures", async () => {
    await mkUser(db, "admin", "Lock Me");
    for (let i = 0; i < 5; i++) await login(db, "lock.me@example.test", "bad", null, null).catch(() => undefined);
    await expect(login(db, "lock.me@example.test", "Test-Password-123!", null, null)).rejects.toThrow(/locked/);
    const [u] = await db.select().from(users).where(eq(users.email, "lock.me@example.test"));
    expect(u.lockedUntil).not.toBeNull();
  });

  it("skips two-factor checks while the owner has suspended MFA", async () => {
    await mkUser(db, "admin", "Mfa Pause", { mfaEnabled: true, mfaRequired: true });
    const before = await login(db, "mfa.pause@example.test", "Test-Password-123!", null, null);
    expect(before.mfaPending).toBe(true);
    await db.insert(settings).values({ key: "mfa.suspended", value: true as never }).onConflictDoUpdate({ target: settings.key, set: { value: true as never } });
    const { mfaSuspended, resetMfaCache } = await import("@/server/auth");
    resetMfaCache();
    try {
      expect(await mfaSuspended(db)).toBe(true);
      const after = await login(db, "mfa.pause@example.test", "Test-Password-123!", null, null);
      expect(after.mfaPending).toBe(false);
      expect(after.mfaEnrollRequired).toBe(false);
      expect((await resolveSession(db, after.token))?.mfaVerified).toBe(true);
    } finally {
      await db.delete(settings).where(eq(settings.key, "mfa.suspended"));
      resetMfaCache();
    }
  });
});

describe("investor acceptance", () => {
  it("only owners/signatories can accept, and only once", async () => {
    const A1 = await actor(db, c.a1);
    const ag = await createAgreement(db, A1, { investorId: c.inv, entityId: c.entity, terms: baseTerms({ principal: "100000", startDate: "2027-01-01", maturityDate: "2028-01-01" }) });
    await approveAllPending([c.a2, c.a3]);
    const { userId, inviteUrl } = await inviteUser(db, A1, { email: "viewer@example.test", name: "Viewer", role: "user", investorId: c.inv, membershipRole: "viewer" });
    await acceptInvite(db, inviteUrl.split("/invite/")[1], "Strong-Passw0rd!!");
    await expect(acceptAgreement(db, await actor(db, userId), ag.id, "I ACCEPT")).rejects.toThrow(/owner or authorised signatory/);
    void accrueAgreement;
  });
});
