/**
 * Demo seed with FICTIONAL investors only. Drives the real services (maker →
 * checker approvals, postings, accruals) so the demo data is produced by the
 * same rules as production. Credentials are random and written to
 * .data/demo-credentials.txt (git-ignored) — never into source.
 *
 *   npm run setup        # migrate + seed (local PGlite)
 *   SEED_FORCE=1 npm run db:seed   # seed even if users exist
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { createDb, setDb, type DB } from "../src/db/client";
import { businessEntities, holidays, users, benchmarkRates, scheduleInstalments, settings } from "../src/db/schema";
import { bootstrapSystem } from "../src/server/bootstrap";
import { encryptField, generateTotpSecret, hashPassword } from "../src/server/crypto";
import { loadActor, type Actor } from "../src/server/rbac";
import { assignCoordinator, createInvestor, addNote } from "../src/server/investors";
import { acceptAgreement, createAgreement, currentInstalments } from "../src/server/agreements";
import { decideApproval, listApprovals } from "../src/server/approvals";
import { inviteUser, acceptInvite } from "../src/server/auth";
import { recordDisbursement, recordPayment, requestSettlement, requestWaiver } from "../src/server/payments";
import { runDailyJob, runDispatchJob } from "../src/server/jobs";
import { createTask, createThread, createTicket, postMessage, replyTicket } from "../src/server/communication";
import { requestUpload, finalizeUpload } from "../src/server/documents";
import { localWrite } from "../src/server/storage";
import { toPdf } from "../src/server/exporters";
import { importBankStatement } from "../src/server/reconciliation";
import type { AgreementTerms } from "../src/domain/interest";
import { addDays, addMonths, today } from "../src/domain/dates";
import { dec } from "../src/domain/money";

const TODAY = today();
const creds: string[] = [];
const pw = () => `Ic-${crypto.randomBytes(9).toString("base64url")}!7`;

async function user(db: DB, role: "admin" | "coordinator", name: string, email: string, extra: Record<string, unknown> = {}) {
  const password = pw();
  const mfa = role === "admin" ? generateTotpSecret() : null;
  const [u] = await db
    .insert(users)
    .values({ email, name, role, status: "active", passwordHash: await hashPassword(password), allEntities: role === "admin", mfaRequired: role === "admin", mfaEnabled: !!mfa, mfaSecretEnc: mfa ? encryptField(mfa) : null, emailVerifiedAt: new Date(), ...extra })
    .returning();
  creds.push(`${role.padEnd(12)} ${email.padEnd(34)} ${password}${mfa ? `   TOTP secret: ${mfa}` : ""}`);
  return u;
}

async function A(db: DB, id: string): Promise<Actor> {
  const a = await loadActor(db, id, { ip: "127.0.0.1", userAgent: "seed" });
  if (!a) throw new Error("inactive actor");
  return a;
}

function terms(t: Omit<Partial<AgreementTerms>, "interest" | "repayment"> & { interest?: Partial<AgreementTerms["interest"]>; repayment?: Partial<AgreementTerms["repayment"]> }): AgreementTerms {
  const base: AgreementTerms = {
    currency: "INR",
    principal: "1000000",
    startDate: "2026-01-01",
    maturityDate: "2027-01-01",
    interest: { basis: "reducing_balance", dayCount: "ACT_365F", regime: { kind: "fixed", rate: "0.12" }, compounding: "none", accrual: "daily", interestPayment: "periodic", overdue: { kind: "rate", annualRate: "0.02", graceDays: 7 } },
    repayment: { pattern: "emi", frequency: "monthly", businessDay: "following", endOfMonth: false, allocationOrder: ["fees", "penalty", "interest", "principal"], graceDays: 3 },
    prepayment: { allowed: true, lockInMonths: 6, penaltyRate: null },
  };
  return { ...base, ...t, interest: { ...base.interest, ...(t.interest ?? {}) }, repayment: { ...base.repayment, ...(t.repayment ?? {}) } } as AgreementTerms;
}

async function approveAll(db: DB, checkers: Actor[], filter?: (code: string) => boolean) {
  for (let pass = 0; pass < 3; pass++) {
    const pending = await listApprovals(db, checkers[0], { status: "pending" });
    if (!pending.length) return;
    for (const p of pending) {
      if (filter && !filter(p.r.code)) continue;
      for (const c of checkers) {
        if (c.userId === p.r.makerId) continue;
        try {
          const r = await decideApproval(db, c, p.r.id, "approve", "Verified against evidence (seed)");
          if (r.status !== "pending") break;
        } catch {
          /* already approved by this checker */
        }
      }
    }
  }
}

async function uploadPdf(db: DB, actor: Actor, opts: { investorId?: string; agreementId?: string; category: string; title: string; visibility?: "investor" | "internal"; expiresOn?: string; lines: string[] }) {
  const pdf = toPdf({ title: opts.title, subtitle: "Fictional demonstration document", columns: [{ key: "l", label: "Content", width: 700 }], rows: opts.lines.map((l) => ({ l })) });
  const r = await requestUpload(db, actor, { investorId: opts.investorId, agreementId: opts.agreementId, category: opts.category, title: opts.title, visibility: opts.visibility ?? "investor", filename: `${opts.title.replace(/\W+/g, "-").toLowerCase()}.pdf`, mimeType: "application/pdf", sizeBytes: pdf.length, expiresOn: opts.expiresOn });
  const key = new URL(r.upload.url, "http://x").searchParams.get("t");
  // local driver: decode the signed token payload for the storage key
  const payload = JSON.parse(Buffer.from(key!.split(".")[0], "base64url").toString("utf8")) as { k: string };
  await localWrite(payload.k, pdf);
  await finalizeUpload(db, actor, r.versionId);
}

(async () => {
  const { db, close } = await createDb(process.env.DATABASE_URL, { migrate: true });
  setDb(db);
  await bootstrapSystem(db);
  const existing = await db.select({ n: sql<number>`count(*)::int` }).from(users);
  if (existing[0].n > 0 && !process.env.SEED_FORCE) {
    console.log("[seed] users already exist — skipping (set SEED_FORCE=1 or run npm run db:reset first).");
    await close();
    process.exit(0);
  }
  if (process.env.NODE_ENV === "production" && process.env.SEED_ALLOW_PRODUCTION !== "yes") {
    console.error("[seed] refusing to seed demo data in production.");
    process.exit(1);
  }
  console.log("[seed] creating entities, users and fictional investors…");
  const [hq] = await db.insert(businessEntities).values({ code: "AE-HQ", name: "Akshara Enterprises Pvt Ltd", kind: "company", baseCurrency: "INR", registrationNo: "DEMO-CIN-0001" }).returning();
  const [infra] = await db.insert(businessEntities).values({ code: "AE-INFRA", name: "Akshara Infrastructure Division", kind: "division", parentId: hq.id, baseCurrency: "INR" }).returning();
  const [exp] = await db.insert(businessEntities).values({ code: "AE-GLOBAL", name: "Akshara Global Trading (USD)", kind: "division", parentId: hq.id, baseCurrency: "USD" }).returning();
  for (const [d, n] of [["2026-01-26", "Republic Day"], ["2026-08-15", "Independence Day"], ["2026-10-02", "Gandhi Jayanti"], ["2026-11-08", "Diwali"], ["2027-01-26", "Republic Day"]]) await db.insert(holidays).values({ date: d, name: n }).onConflictDoNothing();
  await db.insert(benchmarkRates).values([
    { benchmark: "REPO", effectiveFrom: "2025-06-06", rate: "0.0550", source: "Demo benchmark series" },
    { benchmark: "REPO", effectiveFrom: "2026-02-07", rate: "0.0525", source: "Demo benchmark series" },
    { benchmark: "REPO", effectiveFrom: "2026-08-08", rate: "0.0575", source: "Demo benchmark series" },
  ]);

  const admin = await user(db, "admin", "Ananya Rao", "admin@investorscircle.test", { title: "Head of Finance" });
  const checker = await user(db, "admin", "Vikram Shetty", "checker@investorscircle.test", { title: "Finance Controller" });
  const ops = await user(db, "admin", "Leela Nair", "ops@investorscircle.test", { title: "Operations Manager" });
  const c1 = await user(db, "coordinator", "Rohan Desai", "rohan@investorscircle.test", { title: "Senior Relationship Coordinator", phone: "+91 90000 00001" });
  const c2 = await user(db, "coordinator", "Priya Menon", "priya@investorscircle.test", { title: "Relationship Coordinator", phone: "+91 90000 00002" });
  await user(db, "coordinator", "Kabir Joshi", "kabir@investorscircle.test", { title: "Relationship Coordinator (new — unassigned)" });
  const ADM = await A(db, admin.id);
  const CHK = await A(db, checker.id);
  const OPS = await A(db, ops.id);
  const checkers = [CHK, OPS, ADM];

  const mkInv = async (input: Parameters<typeof createInvestor>[2], coord: string, portalEmail?: string, portalName?: string) => {
    const inv = await db.transaction((tx) => createInvestor(tx, ADM, input));
    await db.transaction((tx) => assignCoordinator(tx, ADM, { investorId: inv.id, coordinatorId: coord, role: "primary", effectiveFrom: "2025-01-01", reason: "Initial assignment" }));
    if (portalEmail) {
      const { inviteUrl } = await db.transaction((tx) => inviteUser(tx, ADM, { email: portalEmail, name: portalName ?? input.legalName, role: "user", investorId: inv.id, membershipRole: "owner", phone: "+91 98000 00000" }));
      const password = pw();
      await acceptInvite(db, inviteUrl.split("/invite/")[1], password);
      creds.push(`${"user".padEnd(12)} ${portalEmail.padEnd(34)} ${password}   (${input.legalName})`);
    }
    return inv;
  };

  const meera = await mkInv({ kind: "individual", legalName: "Meera Raghavan", email: "meera.raghavan@example.test", phone: "+91 98450 11111", idType: "PAN", idNumber: "AAAPZ1234C", bankName: "Demo Bank", bankIfsc: "DEMO0001234", bankAccount: "501000123456", entityIds: [hq.id, infra.id], address: { city: "Bengaluru", state: "Karnataka", country: "India" } }, c1.id, "meera@investor.test", "Meera Raghavan");
  const northwind = await mkInv({ kind: "corporate", legalName: "Northwind Capital LLP", organisation: "Northwind Capital", email: "treasury@northwind.example.test", idType: "LLPIN", idNumber: "AAA-0001", bankName: "Demo Bank", bankIfsc: "DEMO0005678", bankAccount: "601000987654", entityIds: [hq.id, infra.id], representatives: [{ name: "Farah Siddiqui", designation: "Partner", email: "farah@northwind.example.test", isAuthorisedSignatory: true }, { name: "Ravi Kulkarni", designation: "Finance Manager", email: "ravi@northwind.example.test", isAuthorisedSignatory: false }] }, c1.id, "northwind@investor.test", "Farah Siddiqui");
  const lotus = await mkInv({ kind: "corporate", legalName: "Lotus Family Office Pvt Ltd", organisation: "Lotus Family Office", email: "office@lotus.example.test", idType: "CIN", idNumber: "U00000KA2020PTC000001", entityIds: [hq.id] }, c2.id, "lotus@investor.test", "Lotus Family Office");
  const sanjay = await mkInv({ kind: "individual", legalName: "Sanjay Iyer", email: "sanjay.iyer@example.test", idType: "PAN", idNumber: "BBBPZ5678D", bankName: "Demo Bank", bankIfsc: "DEMO0002468", bankAccount: "701000111222", entityIds: [hq.id, infra.id] }, c2.id, "sanjay@investor.test", "Sanjay Iyer");
  const greenfield = await mkInv({ kind: "corporate", legalName: "Greenfield Holdings LLP", organisation: "Greenfield Holdings", email: "accounts@greenfield.example.test", entityIds: [infra.id] }, c1.id);
  const harbour = await mkInv({ kind: "corporate", legalName: "Blue Harbour Investments Ltd", organisation: "Blue Harbour", email: "ops@blueharbour.example.test", defaultCurrency: "USD", entityIds: [exp.id] }, c2.id);
  const kavya = await mkInv({ kind: "individual", legalName: "Kavya Menon", email: "kavya.menon@example.test", entityIds: [hq.id] }, c1.id);
  // a coordinator-drafted investor awaiting approval
  const C1 = await A(db, c1.id);
  await db.transaction((tx) => createInvestor(tx, C1, { kind: "individual", legalName: "Aditya Bose", email: "aditya.bose@example.test", note: "Referred by Northwind; KYC pending" }));

  console.log("[seed] creating agreements across rate regimes and repayment patterns…");
  const mkAgr = async (investorId: string, entityId: string, purpose: string, t: AgreementTerms, opts: { approve?: boolean; accept?: boolean; fund?: { date: string; amount: string; ref: string }[] } = {}) => {
    const r = await db.transaction((tx) => createAgreement(tx, ADM, { investorId, entityId, purpose, terms: t, submit: true }));
    if (opts.approve === false) return r.id;
    await approveAll(db, checkers);
    if (opts.accept === false) return r.id;
    const memberUser = (await db.execute<{ user_id: string }>(sql`select user_id from investor_memberships where investor_id = ${investorId} limit 1`)) as unknown as { rows: { user_id: string }[] };
    if (memberUser.rows[0]) {
      const investorActor = await A(db, memberUser.rows[0].user_id); // load outside the transaction (single-connection PGlite)
      await db.transaction((tx) => acceptAgreement(tx, investorActor, r.id, "I ACCEPT"));
    }
    else {
      const { markSigned } = await import("../src/server/agreements");
      await db.transaction((tx) => markSigned(tx, ADM, r.id, "Signed copy received (seed)"));
    }
    for (const f of opts.fund ?? []) {
      await db.transaction((tx) => recordDisbursement(tx, ADM, { agreementId: r.id, trancheRef: f.ref, grossAmount: f.amount, valueDate: f.date, bankReference: `UTRCAP${crypto.randomBytes(4).toString("hex").toUpperCase()}` }));
      await approveAll(db, checkers);
    }
    return r.id;
  };

  const a1 = await mkAgr(meera.id, hq.id, "Working capital — retail expansion", terms({ principal: "2500000", startDate: "2025-10-01", maturityDate: "2027-10-01", interest: { regime: { kind: "fixed", rate: "0.12" } }, repayment: { pattern: "emi", frequency: "monthly" } }), { fund: [{ date: "2025-10-01", amount: "2500000", ref: "T1" }] });
  const a2 = await mkAgr(northwind.id, infra.id, "Project finance — solar EPC", terms({ principal: "15000000", startDate: "2025-07-01", maturityDate: "2028-07-01", interest: { regime: { kind: "floating", benchmark: "REPO", spread: "0.055", floor: "0.10", cap: "0.135", resets: [{ effectiveFrom: "2025-07-01", benchmarkRate: "0.055", source: "Demo REPO" }, { effectiveFrom: "2026-02-07", benchmarkRate: "0.0525", source: "Demo REPO" }, { effectiveFrom: "2026-08-08", benchmarkRate: "0.0575", source: "Demo REPO" }] } }, repayment: { pattern: "interest_only", frequency: "quarterly" }, tranches: [{ date: "2025-07-01", amount: "10000000", ref: "T1" }, { date: "2026-01-15", amount: "5000000", ref: "T2" }] }), { fund: [{ date: "2025-07-01", amount: "10000000", ref: "T1" }, { date: "2026-01-15", amount: "5000000", ref: "T2" }] });
  const a3 = await mkAgr(lotus.id, hq.id, "Inventory financing", terms({ principal: "8000000", startDate: "2026-01-01", maturityDate: "2028-01-01", interest: { basis: "compound", compounding: "quarterly", interestPayment: "deferred", regime: { kind: "fixed", rate: "0.115" } }, repayment: { pattern: "bullet", frequency: "annual" } }), { fund: [{ date: "2026-01-01", amount: "8000000", ref: "T1" }] });
  const a4 = await mkAgr(sanjay.id, infra.id, "Equipment purchase", terms({ principal: "1200000", startDate: "2025-11-15", maturityDate: "2027-11-15", interest: { regime: { kind: "step", steps: [{ from: "2025-11-15", to: "2026-11-15", rate: "0.105" }, { from: "2026-11-15", rate: "0.125" }] } }, repayment: { pattern: "equal_principal", frequency: "quarterly" } }), { fund: [{ date: "2025-11-15", amount: "1200000", ref: "T1" }] });
  const a5 = await mkAgr(greenfield.id, infra.id, "Bridge loan (discounted)", terms({ principal: "5000000", startDate: "2026-06-01", maturityDate: "2027-06-01", interest: { regime: { kind: "zero" }, upfrontDiscount: "450000", overdue: null }, repayment: { pattern: "bullet", frequency: "annual" } }), { fund: [{ date: "2026-06-01", amount: "5000000", ref: "T1" }] });
  const a6 = await mkAgr(harbour.id, exp.id, "Trade finance (USD)", terms({ currency: "USD", principal: "250000", startDate: "2026-03-01", maturityDate: "2027-03-01", interest: { dayCount: "ACT_360", regime: { kind: "fixed", rate: "0.085" } }, repayment: { pattern: "interest_only", frequency: "monthly" } }), { fund: [{ date: "2026-03-01", amount: "250000", ref: "T1" }] });
  const a7 = await mkAgr(kavya.id, hq.id, "Short-term facility (tiered)", terms({ principal: "3000000", startDate: "2026-04-01", maturityDate: "2027-04-01", interest: { regime: { kind: "tiered", mode: "marginal", slabs: [{ upTo: "2000000", rate: "0.11" }, { upTo: null, rate: "0.13" }] } }, repayment: { pattern: "interest_only", frequency: "monthly", moratorium: { months: 2, type: "interest", interestTreatment: "accrue" } } }), { fund: [{ date: "2026-04-01", amount: "3000000", ref: "T1" }] });
  const a8 = await mkAgr(meera.id, hq.id, "Seasonal stock (settled)", terms({ principal: "500000", startDate: "2026-02-01", maturityDate: "2026-08-01", interest: { regime: { kind: "fixed", rate: "0.10" } }, repayment: { pattern: "bullet", frequency: "monthly" } }), { fund: [{ date: "2026-02-01", amount: "500000", ref: "T1" }] });
  // lifecycle examples
  await mkAgr(sanjay.id, hq.id, "Expansion facility (awaiting investor acceptance)", terms({ principal: "2000000", startDate: "2027-01-15", maturityDate: "2029-01-15", interest: { regime: { kind: "fixed", rate: "0.118" } }, repayment: { pattern: "emi", frequency: "monthly", moratorium: { months: 3, type: "principal", interestTreatment: "accrue" } } }), { accept: false });

  console.log("[seed] posting repayments chronologically (accruals run up to each payment date)…");
  const payInstalments = async (agreementId: string, opts: { tdsRate?: string; skipFrom?: string; partial?: { date: string; fraction: string } } = {}) => {
    const inst = (await currentInstalments(db, agreementId)).filter((i) => i.dueDate <= TODAY && (!opts.skipFrom || i.dueDate < opts.skipFrom));
    for (const i of inst) {
      const interest = dec(i.interestDue);
      const tds = interest.times(opts.tdsRate ?? "0").toDecimalPlaces(2);
      let gross = dec(i.totalDue);
      if (opts.partial && i.dueDate === opts.partial.date) gross = gross.times(opts.partial.fraction).toDecimalPlaces(2);
      if (gross.lte(0)) continue;
      const cash = gross.minus(tds);
      await db.transaction((tx) => recordPayment(tx, ADM, { agreementId, paymentDate: i.dueDate > TODAY ? TODAY : i.dueDate, cashAmount: cash.toFixed(2), tdsAmount: tds.toFixed(2), method: "neft", utr: `UTR${i.dueDate.replace(/-/g, "")}${crypto.randomBytes(3).toString("hex").toUpperCase()}`, notes: `Instalment #${i.seq}` }));
      await approveAll(db, checkers);
    }
  };
  await payInstalments(a1, { tdsRate: "0.10" });
  await payInstalments(a2, { tdsRate: "0.10" });
  await payInstalments(a4, { tdsRate: "0.10", skipFrom: addDays(TODAY, -60) }); // leaves a recent instalment overdue
  await payInstalments(a6);
  await payInstalments(a7, { tdsRate: "0.10", skipFrom: addMonths(TODAY.slice(0, 7) + "-01", -1), partial: undefined });
  await payInstalments(a8, { tdsRate: "0.10" });

  console.log("[seed] running daily processing through today…");
  await runDailyJob(db, TODAY, { triggeredBy: "seed", budgetMs: 10 * 60_000 });

  // a8 was repaid on the business-day-adjusted due date, so two extra days of interest accrued: waive it, then settle.
  try {
    const { agreementBalances } = await import("../src/server/ledger");
    const bal = await agreementBalances(db, a8);
    if (dec(bal.interestPayable).gt(0)) {
      await db.transaction((tx) => requestWaiver(tx, ADM, { agreementId: a8, component: "interest", amount: bal.interestPayable, effectiveDate: TODAY, reason: "Residual interest for weekend-adjusted final payment date" }));
      await approveAll(db, checkers);
    }
  } catch (e) {
    console.log(`[seed] waiver skipped: ${(e as Error).message}`);
  }
  try {
    await db.transaction((tx) => requestSettlement(tx, ADM, a8, "Final settlement — fully repaid"));
    await approveAll(db, checkers);
  } catch (e) {
    console.log(`[seed] settlement skipped: ${(e as Error).message}`);
  }
  // a pending waiver for the queue
  try {
    await db.transaction((tx) => requestWaiver(tx, ADM, { agreementId: a4, component: "penalty", amount: "50.00", effectiveDate: TODAY, reason: "Goodwill waiver on delayed instalment (awaiting checker)" }));
  } catch {
    /* no penalty yet */
  }
  await mkAgr(northwind.id, hq.id, "Proposed term loan (pending approval)", terms({ principal: "20000000", startDate: "2027-02-01", maturityDate: "2030-02-01", interest: { regime: { kind: "fixed", rate: "0.1125" } }, repayment: { pattern: "balloon", frequency: "quarterly", balloonAmount: "8000000" } }), { approve: false });
  // a pending coordinator-submitted payment
  const a1next = (await currentInstalments(db, a1)).find((i) => i.status !== "paid" && i.dueDate > TODAY);
  void a1next;

  console.log("[seed] documents, conversations, tickets, tasks and notes…");
  await uploadPdf(db, ADM, { agreementId: a1, category: "signed_agreement", title: "Signed lending agreement AGR-00001", lines: ["Fictional signed agreement for demonstration.", "Principal INR 25,00,000 · 12% p.a. reducing balance · 24 monthly EMIs."] });
  await uploadPdf(db, ADM, { investorId: meera.id, category: "identification", title: "PAN card (demo)", visibility: "investor", expiresOn: addDays(TODAY, 20), lines: ["Fictional KYC record."] });
  await uploadPdf(db, ADM, { investorId: northwind.id, category: "corporate_record", title: "LLP agreement & board resolution", lines: ["Fictional corporate record."] });
  await uploadPdf(db, ADM, { investorId: northwind.id, category: "internal_memo", title: "Credit committee note (internal)", visibility: "internal", lines: ["Internal memo — never visible to the investor."] });
  await uploadPdf(db, ADM, { investorId: meera.id, category: "withholding_certificate", title: "TDS certificate Q2 FY26-27", lines: ["Fictional withholding certificate."] });

  const C2 = await A(db, c2.id);
  const meeraUser = (await db.select().from(users).where(eq(users.email, "meera@investor.test")))[0];
  const MEERA = await A(db, meeraUser.id);
  const th = await db.transaction((tx) => createThread(tx, MEERA, { investorId: meera.id, kind: "meeting_request", subject: "Review of upcoming renewal", body: "Could we meet next week to discuss renewing my facility after maturity?" }));
  await db.transaction((tx) => postMessage(tx, C1, th.id, "Happy to — I have proposed Thursday 11:00. I will bring the renewal term sheet."));
  await db.transaction((tx) => postMessage(tx, C1, th.id, "Internal: investor prefers quarterly interest on renewal.", true));
  const tk = await db.transaction((tx) => createTicket(tx, MEERA, { investorId: meera.id, category: "statement", priority: "normal", subject: "Interest certificate for FY 2025-26", body: "Please share the interest and TDS certificate for last financial year." }));
  await db.transaction((tx) => replyTicket(tx, C1, tk.id, "Uploaded under Documents → Withholding certificates. Let me know if anything else is needed."));
  const sanjayUser = (await db.select().from(users).where(eq(users.email, "sanjay@investor.test")))[0];
  const SANJAY = await A(db, sanjayUser.id);
  await db.transaction((tx) => createTicket(tx, SANJAY, { investorId: sanjay.id, category: "payment", priority: "high", subject: "Missing instalment credit", body: "My latest quarterly instalment has not been credited." }));
  await db.transaction((tx) => createTask(tx, C1, { title: "Collect updated KYC from Meera Raghavan", kind: "document_request", investorId: meera.id, dueDate: addDays(TODAY, 5) }));
  await db.transaction((tx) => createTask(tx, C1, { title: "Follow up on Northwind tranche 3 interest", kind: "follow_up", investorId: northwind.id, dueDate: addDays(TODAY, 2) }));
  await db.transaction((tx) => createTask(tx, C2, { title: "Call Sanjay Iyer about overdue instalment", kind: "follow_up", investorId: sanjay.id, dueDate: TODAY }));
  await db.transaction((tx) => addNote(tx, C1, northwind.id, { kind: "meeting_minutes", body: "Quarterly review with Farah Siddiqui. Comfortable with floating rate; asked about prepayment flexibility in 2027.", contactAt: new Date().toISOString() }));

  // a bank statement import with matches and an exception
  const paid = (await db.execute(sql`select utr, cash_amount::text as amt, payment_date::text as d from payments where status = 'posted' and entity_id = ${hq.id} order by payment_date desc limit 3`)) as unknown as { rows: { utr: string; amt: string; d: string }[] };
  const csv = ["Date,Description,Reference,Debit,Credit", ...paid.rows.map((p) => `${p.d},NEFT to investor,${p.utr},${p.amt},`), `${TODAY},Unknown transfer,UTRUNKNOWN01,12500.00,`].join("\n");
  await db.transaction((tx) => importBankStatement(tx, ADM, { entityId: hq.id, filename: "demo-bank-statement.csv", csv }));

  await db.insert(settings).values({ key: "treasury.cash", value: { amount: "18500000.00", currency: "INR", asOf: TODAY, source: "Demo bank balance confirmation" } }).onConflictDoNothing();
  await runDispatchJob(db, { triggeredBy: "seed" });

  const overdue = await db.select({ n: sql<number>`count(*)::int` }).from(scheduleInstalments).where(eq(scheduleInstalments.status, "overdue"));
  const out = path.resolve(".data/demo-credentials.txt");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, [`Investors Circle demo credentials (generated ${new Date().toISOString()}) — FICTIONAL DATA, local use only.`, "Admins have MFA enabled: add the TOTP secret to an authenticator app, or run: npm run totp -- <email>", "", ...creds, ""].join("\n"));
  console.log(`[seed] done. ${overdue[0].n} overdue instalment(s) for the demo.`);
  console.log(`[seed] credentials written to ${out}`);
  void [a3, a5, ops];
  await close();
  process.exit(0);
})().catch((e) => {
  console.error("[seed] failed:", e);
  process.exit(1);
});
