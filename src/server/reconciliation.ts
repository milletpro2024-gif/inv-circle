/**
 * Bank reconciliation: CSV statement import with row-level validation, automatic
 * matching on UTR + amount, and manual review of unmatched, partial and split items.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Executor } from "@/db/client";
import { bankStatementImports, disbursements, fundingAgreements, journalEntries, payments, reconciliationItems } from "@/db/schema";
import { parseDateInput } from "@/domain/dates";
import { dec, parseMoneyInput, sum } from "@/domain/money";
import { audit } from "./audit";
import { invalid, notFound } from "./errors";
import { type Actor, entityAllowed, requirePermission } from "./rbac";

export function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((x) => x.trim() !== "")) out.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== "")) out.push(row);
  return out;
}

export interface ParsedBankRow {
  rowNo: number;
  txnDate: string;
  direction: "debit" | "credit";
  amount: string;
  reference: string | null;
  description: string | null;
}

/** Expected header: date, description, reference, debit, credit (case-insensitive, any order). */
export function validateStatementRows(text: string): { rows: ParsedBankRow[]; rejected: { rowNo: number; errors: string[]; raw: string[] }[] } {
  const all = parseCsv(text.replace(/^\uFEFF/, ""));
  if (!all.length) throw invalid("The file is empty.");
  const header = all[0].map((h) => h.trim().toLowerCase());
  const idx = (names: string[]) => header.findIndex((h) => names.includes(h));
  const iDate = idx(["date", "txn date", "transaction date", "value date"]);
  const iDesc = idx(["description", "narration", "particulars"]);
  const iRef = idx(["reference", "utr", "ref", "cheque/ref no", "ref no"]);
  const iDr = idx(["debit", "withdrawal", "dr"]);
  const iCr = idx(["credit", "deposit", "cr"]);
  if (iDate < 0 || (iDr < 0 && iCr < 0)) throw invalid("Header must include a date column and debit and/or credit columns.");
  const rows: ParsedBankRow[] = [];
  const rejected: { rowNo: number; errors: string[]; raw: string[] }[] = [];
  all.slice(1).forEach((r, k) => {
    const rowNo = k + 2;
    const errors: string[] = [];
    const date = parseDateInput(r[iDate] ?? "");
    if (!date) errors.push("invalid date (use DD/MM/YYYY or YYYY-MM-DD)");
    const dr = iDr >= 0 && (r[iDr] ?? "").trim() ? parseMoneyInput(r[iDr]) : null;
    const cr = iCr >= 0 && (r[iCr] ?? "").trim() ? parseMoneyInput(r[iCr]) : null;
    if (iDr >= 0 && (r[iDr] ?? "").trim() && dr === null) errors.push("invalid debit amount");
    if (iCr >= 0 && (r[iCr] ?? "").trim() && cr === null) errors.push("invalid credit amount");
    if (dr && cr && dec(dr).gt(0) && dec(cr).gt(0)) errors.push("row has both debit and credit");
    if ((!dr || dec(dr).isZero()) && (!cr || dec(cr).isZero())) errors.push("no amount");
    if (errors.length) {
      rejected.push({ rowNo, errors, raw: r });
      return;
    }
    const isDebit = !!dr && dec(dr).gt(0);
    rows.push({
      rowNo,
      txnDate: date!,
      direction: isDebit ? "debit" : "credit",
      amount: dec(isDebit ? dr! : cr!).toFixed(2),
      reference: iRef >= 0 ? (r[iRef] ?? "").trim() || null : null,
      description: iDesc >= 0 ? (r[iDesc] ?? "").trim().slice(0, 300) || null : null,
    });
  });
  return { rows, rejected };
}

export async function importBankStatement(db: Executor, actor: Actor, input: { entityId: string; filename: string; csv: string }) {
  requirePermission(actor, "reconciliation.manage");
  if (!entityAllowed(actor, input.entityId)) throw notFound("Entity");
  if (input.csv.length > 2_000_000) throw invalid("Statement files are limited to 2 MB; split larger files.");
  const { rows, rejected } = validateStatementRows(input.csv);
  const [imp] = await db
    .insert(bankStatementImports)
    .values({ entityId: input.entityId, filename: input.filename.slice(0, 200), rowCount: rows.length + rejected.length, acceptedCount: rows.length, rejectedRows: rejected, importedBy: actor.userId })
    .returning();
  for (const r of rows) {
    await db.insert(reconciliationItems).values({ importId: imp.id, entityId: input.entityId, ...r });
  }
  const matched = await autoMatch(db, input.entityId);
  await audit(db, actor, { action: "reconciliation.imported", targetType: "bank_import", targetId: imp.id, changes: { rows: rows.length, rejected: rejected.length, matched } });
  return { import: imp, accepted: rows.length, rejected, matched };
}

async function markMatched(db: Executor, target: { type: "payment" | "disbursement"; id: string }, status: "matched" | "exception") {
  if (target.type === "payment") {
    const [p] = await db.update(payments).set({ reconciliationStatus: status }).where(eq(payments.id, target.id)).returning();
    if (p?.journalEntryId) await db.update(journalEntries).set({ reconciliationStatus: status }).where(eq(journalEntries.id, p.journalEntryId));
  } else {
    const [d] = await db.select().from(disbursements).where(eq(disbursements.id, target.id));
    if (d?.journalEntryId) await db.update(journalEntries).set({ reconciliationStatus: status }).where(eq(journalEntries.id, d.journalEntryId));
  }
}

/** Match unmatched bank lines to posted payments (debits) and capital receipts (credits) by reference and amount. */
export async function autoMatch(db: Executor, entityId: string): Promise<number> {
  const items = await db.select().from(reconciliationItems).where(and(eq(reconciliationItems.entityId, entityId), eq(reconciliationItems.status, "unmatched")));
  let matched = 0;
  for (const it of items) {
    if (!it.reference) continue;
    if (it.direction === "debit") {
      const cands = await db
        .select()
        .from(payments)
        .where(and(eq(payments.entityId, entityId), eq(payments.status, "posted"), eq(payments.utr, it.reference), sql`${payments.reconciliationStatus} <> 'matched'`));
      if (!cands.length) continue;
      const total = sum(cands.map((c) => c.cashAmount));
      const status = total.eq(it.amount) ? (cands.length > 1 ? "split" : "matched") : "partial";
      await db
        .update(reconciliationItems)
        .set({ status, matchedAmount: total.toFixed(2), matches: cands.map((c) => ({ type: "payment" as const, id: c.id, amount: c.cashAmount })) })
        .where(eq(reconciliationItems.id, it.id));
      for (const c of cands) await markMatched(db, { type: "payment", id: c.id }, status === "partial" ? "exception" : "matched");
      if (status !== "partial") matched++;
    } else {
      const cands = await db
        .select({ d: disbursements })
        .from(disbursements)
        .innerJoin(fundingAgreements, eq(fundingAgreements.id, disbursements.agreementId))
        .where(and(eq(fundingAgreements.entityId, entityId), eq(disbursements.status, "posted"), eq(disbursements.bankReference, it.reference)));
      if (!cands.length) continue;
      const total = sum(cands.map((c) => c.d.netAmount));
      const status = total.eq(it.amount) ? "matched" : "partial";
      await db
        .update(reconciliationItems)
        .set({ status, matchedAmount: total.toFixed(2), matches: cands.map((c) => ({ type: "disbursement" as const, id: c.d.id, amount: c.d.netAmount })) })
        .where(eq(reconciliationItems.id, it.id));
      for (const c of cands) await markMatched(db, { type: "disbursement", id: c.d.id }, status === "partial" ? "exception" : "matched");
      if (status === "matched") matched++;
    }
  }
  return matched;
}

export async function manualMatch(db: Executor, actor: Actor, itemId: string, paymentIds: string[], note: string) {
  requirePermission(actor, "reconciliation.manage");
  const [it] = await db.select().from(reconciliationItems).where(eq(reconciliationItems.id, itemId));
  if (!it || !entityAllowed(actor, it.entityId)) throw notFound("Bank line");
  if (!paymentIds.length) throw invalid("Select at least one payment.");
  const ps = await db.select().from(payments).where(and(inArray(payments.id, paymentIds), eq(payments.entityId, it.entityId), eq(payments.status, "posted")));
  if (ps.length !== paymentIds.length) throw invalid("Only posted payments of this entity can be matched.");
  const total = sum(ps.map((p) => p.cashAmount));
  const status = total.eq(it.amount) ? (ps.length > 1 ? "split" : "matched") : "partial";
  await db
    .update(reconciliationItems)
    .set({ status, matchedAmount: total.toFixed(2), matches: ps.map((p) => ({ type: "payment" as const, id: p.id, amount: p.cashAmount })), reviewedBy: actor.userId, note })
    .where(eq(reconciliationItems.id, itemId));
  for (const p of ps) await markMatched(db, { type: "payment", id: p.id }, status === "partial" ? "exception" : "matched");
  await audit(db, actor, { action: "reconciliation.manual_match", targetType: "bank_line", targetId: itemId, reason: note, changes: { paymentIds, status } });
}

export async function ignoreItem(db: Executor, actor: Actor, itemId: string, note: string) {
  requirePermission(actor, "reconciliation.manage");
  const [it] = await db.select().from(reconciliationItems).where(eq(reconciliationItems.id, itemId));
  if (!it || !entityAllowed(actor, it.entityId)) throw notFound("Bank line");
  if (!note.trim()) throw invalid("Explain why this line is excluded.");
  await db.update(reconciliationItems).set({ status: "ignored", reviewedBy: actor.userId, note }).where(eq(reconciliationItems.id, itemId));
  await audit(db, actor, { action: "reconciliation.ignored", targetType: "bank_line", targetId: itemId, reason: note });
}

export async function reconciliationOverview(db: Executor, actor: Actor) {
  requirePermission(actor, "reconciliation.manage");
  const items = await db.select().from(reconciliationItems).orderBy(desc(reconciliationItems.txnDate)).limit(500);
  const visible = items.filter((i) => entityAllowed(actor, i.entityId));
  const unreconciledPayments = await db
    .select({ p: payments, agreementCode: fundingAgreements.code })
    .from(payments)
    .innerJoin(fundingAgreements, eq(fundingAgreements.id, payments.agreementId))
    .where(and(eq(payments.status, "posted"), sql`${payments.reconciliationStatus} <> 'matched'`))
    .orderBy(desc(payments.paymentDate))
    .limit(200);
  const imports = await db.select().from(bankStatementImports).orderBy(desc(bankStatementImports.createdAt)).limit(20);
  return { items: visible, unreconciledPayments: unreconciledPayments.filter((x) => entityAllowed(actor, x.p.entityId)), imports };
}
