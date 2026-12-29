/**
 * Double-entry ledger — the authoritative source of posted financial values.
 * Entries balance per currency (checked here and by a deferred DB trigger),
 * are idempotent on a unique posting key, and are never edited or deleted:
 * corrections are reversal or adjustment entries.
 */
import { and, asc, eq, inArray, lte, sql, desc } from "drizzle-orm";
import type { Executor } from "@/db/client";
import { journalEntries, journalLines, ledgerAccounts } from "@/db/schema";
import { D, dec, moneyStr, type Dec } from "@/domain/money";
import { today, type BizDate } from "@/domain/dates";
import type { PrincipalEvent } from "@/domain/interest";
import { invalid, invalidState, notFound } from "./errors";
import { rows } from "./ids";

export const ACCOUNTS = {
  BANK: "1000",
  PREPAID_DISCOUNT: "1200",
  ADVANCES: "1300",
  OVERPAYMENTS: "1310",
  PRINCIPAL: "2000",
  INTEREST_PAYABLE: "2100",
  PENALTY_PAYABLE: "2150",
  FEES_PAYABLE: "2160",
  TDS_PAYABLE: "2200",
  INTEREST_EXPENSE: "5000",
  DISCOUNT_EXPENSE: "5050",
  PENALTY_EXPENSE: "5100",
  FEES_EXPENSE: "5200",
  ADJUSTMENTS: "4900",
} as const;
export type AccountCode = (typeof ACCOUNTS)[keyof typeof ACCOUNTS];

export const CHART: { code: AccountCode; name: string; type: string; normal: "debit" | "credit" }[] = [
  { code: "1000", name: "Bank — operating accounts", type: "asset", normal: "debit" },
  { code: "1200", name: "Prepaid interest (upfront discount)", type: "asset", normal: "debit" },
  { code: "1300", name: "Advances paid to investors", type: "asset", normal: "debit" },
  { code: "1310", name: "Overpayments recoverable", type: "asset", normal: "debit" },
  { code: "2000", name: "Investor principal payable", type: "liability", normal: "credit" },
  { code: "2100", name: "Interest payable", type: "liability", normal: "credit" },
  { code: "2150", name: "Default / penal interest payable", type: "liability", normal: "credit" },
  { code: "2160", name: "Fees & charges payable", type: "liability", normal: "credit" },
  { code: "2200", name: "Tax withheld (TDS) payable", type: "liability", normal: "credit" },
  { code: "4900", name: "Waivers & adjustments", type: "income", normal: "credit" },
  { code: "5000", name: "Interest expense", type: "expense", normal: "debit" },
  { code: "5050", name: "Discount amortisation expense", type: "expense", normal: "debit" },
  { code: "5100", name: "Penal interest expense", type: "expense", normal: "debit" },
  { code: "5200", name: "Fees & charges expense", type: "expense", normal: "debit" },
];

export const CATEGORY_LABELS: Record<string, string> = {
  capital_receipt: "Capital receipt",
  repayment: "Repayment",
  interest_accrual: "Interest accrual",
  discount_amortisation: "Discount amortisation",
  capitalisation: "Interest capitalisation",
  fee_charge: "Fee / charge",
  penalty_accrual: "Default interest",
  waiver: "Waiver",
  refund: "Refund",
  reversal: "Reversal",
  adjustment: "Adjustment",
  advance_application: "Advance applied",
};

export async function seedChartOfAccounts(db: Executor) {
  for (const a of CHART) {
    await db
      .insert(ledgerAccounts)
      .values({ code: a.code, name: a.name, type: a.type, normalBalance: a.normal })
      .onConflictDoNothing({ target: ledgerAccounts.code });
  }
}

export interface LineInput {
  account: AccountCode;
  debit?: string | Dec;
  credit?: string | Dec;
  memo?: string;
}

export interface JournalInput {
  postingKey: string;
  entityId: string;
  agreementId?: string | null;
  investorId?: string | null;
  currency: string;
  category: string;
  effectiveDate: BizDate;
  postingDate?: BizDate;
  description: string;
  lines: LineInput[];
  reference?: string | null;
  paymentMethod?: string | null;
  proofDocumentId?: string | null;
  approvalRequestId?: string | null;
  calculationRunId?: string | null;
  initiatorId?: string | null;
  checkerId?: string | null;
  reversalOfId?: string | null;
  reconciliationStatus?: string;
}

/**
 * Post a balanced journal entry. Must run inside a transaction together with
 * any related state change. Idempotent: an existing posting key returns the
 * existing entry instead of double-posting.
 */
export async function postJournal(db: Executor, input: JournalInput): Promise<{ id: string; entryNo: number; created: boolean }> {
  const [existing] = await db.select({ id: journalEntries.id, entryNo: journalEntries.entryNo }).from(journalEntries).where(eq(journalEntries.postingKey, input.postingKey));
  if (existing) return { ...existing, created: false };
  const lines = input.lines
    .map((l) => ({ ...l, debit: moneyStr(l.debit ?? 0, input.currency), credit: moneyStr(l.credit ?? 0, input.currency) }))
    .filter((l) => !dec(l.debit).isZero() || !dec(l.credit).isZero());
  if (lines.length < 2) throw invalid("A journal entry needs at least two non-zero lines.");
  let dr = new D(0);
  let cr = new D(0);
  for (const l of lines) {
    if (dec(l.debit).lt(0) || dec(l.credit).lt(0)) throw invalid("Journal amounts must be positive; use the opposite side.");
    if (!dec(l.debit).isZero() && !dec(l.credit).isZero()) throw invalid("A journal line cannot have both a debit and a credit.");
    dr = dr.plus(l.debit);
    cr = cr.plus(l.credit);
  }
  if (!dr.eq(cr)) throw invalid(`Journal entry does not balance (debits ${dr.toFixed(2)}, credits ${cr.toFixed(2)}).`);
  const [entry] = await db
    .insert(journalEntries)
    .values({
      postingKey: input.postingKey,
      entityId: input.entityId,
      agreementId: input.agreementId ?? null,
      investorId: input.investorId ?? null,
      currency: input.currency,
      category: input.category,
      effectiveDate: input.effectiveDate,
      postingDate: input.postingDate ?? today(),
      description: input.description,
      reference: input.reference ?? null,
      paymentMethod: input.paymentMethod ?? null,
      proofDocumentId: input.proofDocumentId ?? null,
      approvalRequestId: input.approvalRequestId ?? null,
      calculationRunId: input.calculationRunId ?? null,
      initiatorId: input.initiatorId ?? null,
      checkerId: input.checkerId ?? null,
      reversalOfId: input.reversalOfId ?? null,
      reconciliationStatus: input.reconciliationStatus ?? "not_applicable",
    })
    .returning({ id: journalEntries.id, entryNo: journalEntries.entryNo });
  await db.insert(journalLines).values(
    lines.map((l) => ({
      entryId: entry.id,
      accountCode: l.account,
      currency: input.currency,
      debit: l.debit,
      credit: l.credit,
      agreementId: input.agreementId ?? null,
      investorId: input.investorId ?? null,
      entityId: input.entityId,
      memo: l.memo ?? null,
    })),
  );
  return { ...entry, created: true };
}

/** Mirror an entry with swapped sides. The original is linked, never modified. */
export async function reverseJournal(
  db: Executor,
  entryId: string,
  opts: { reason: string; effectiveDate?: BizDate; initiatorId?: string | null; checkerId?: string | null; approvalRequestId?: string | null },
) {
  const [orig] = await db.select().from(journalEntries).where(eq(journalEntries.id, entryId));
  if (!orig) throw notFound("Journal entry");
  if (orig.reversedById) throw invalidState("This entry has already been reversed.");
  if (orig.reversalOfId) throw invalidState("A reversal entry cannot itself be reversed; post an adjustment instead.");
  const lines = await db.select().from(journalLines).where(eq(journalLines.entryId, entryId));
  const rev = await postJournal(db, {
    postingKey: `reversal:${entryId}`,
    entityId: orig.entityId,
    agreementId: orig.agreementId,
    investorId: orig.investorId,
    currency: orig.currency,
    category: "reversal",
    effectiveDate: opts.effectiveDate ?? orig.effectiveDate,
    description: `Reversal of #${orig.entryNo}: ${opts.reason}`,
    reference: orig.reference,
    reversalOfId: orig.id,
    approvalRequestId: opts.approvalRequestId,
    initiatorId: opts.initiatorId,
    checkerId: opts.checkerId,
    lines: lines.map((l) => ({ account: l.accountCode as AccountCode, debit: l.credit, credit: l.debit, memo: `Reversal: ${l.memo ?? ""}`.trim() })),
  });
  await db.update(journalEntries).set({ reversedById: rev.id }).where(eq(journalEntries.id, entryId));
  return rev;
}

export interface AgreementBalances {
  principal: string;
  interestPayable: string;
  penaltyPayable: string;
  feesPayable: string;
  prepaidDiscount: string;
  advances: string;
  overpayments: string;
  totalPayable: string;
}

/** Signed balance by account for an agreement as of a business date (credit-normal positive for liabilities). */
export async function accountBalances(db: Executor, filter: { agreementId?: string; investorId?: string; entityId?: string; asOf?: BizDate; currency?: string }) {
  const conds = [sql`1=1`];
  if (filter.agreementId) conds.push(sql`l.agreement_id = ${filter.agreementId}`);
  if (filter.investorId) conds.push(sql`l.investor_id = ${filter.investorId}`);
  if (filter.entityId) conds.push(sql`l.entity_id = ${filter.entityId}`);
  if (filter.currency) conds.push(sql`l.currency = ${filter.currency}`);
  if (filter.asOf) conds.push(sql`e.effective_date <= ${filter.asOf}`);
  const res = rows<{ account_code: string; currency: string; debit: string; credit: string }>(
    await db.execute(sql`
      select l.account_code, l.currency, coalesce(sum(l.debit),0)::text as debit, coalesce(sum(l.credit),0)::text as credit
      from journal_lines l join journal_entries e on e.id = l.entry_id
      where ${sql.join(conds, sql` and `)}
      group by l.account_code, l.currency`),
  );
  return res.map((r) => {
    const normal = CHART.find((c) => c.code === r.account_code)?.normal ?? "debit";
    const bal = normal === "credit" ? dec(r.credit).minus(r.debit) : dec(r.debit).minus(r.credit);
    return { account: r.account_code, currency: r.currency, debit: r.debit, credit: r.credit, balance: bal.toFixed(2) };
  });
}

export async function agreementBalances(db: Executor, agreementId: string, asOf?: BizDate): Promise<AgreementBalances> {
  const b = await accountBalances(db, { agreementId, asOf });
  const get = (code: string) => dec(b.find((x) => x.account === code)?.balance ?? "0");
  const principal = get(ACCOUNTS.PRINCIPAL);
  const interest = get(ACCOUNTS.INTEREST_PAYABLE);
  const penalty = get(ACCOUNTS.PENALTY_PAYABLE);
  const fees = get(ACCOUNTS.FEES_PAYABLE);
  return {
    principal: principal.toFixed(2),
    interestPayable: interest.toFixed(2),
    penaltyPayable: penalty.toFixed(2),
    feesPayable: fees.toFixed(2),
    prepaidDiscount: get(ACCOUNTS.PREPAID_DISCOUNT).toFixed(2),
    advances: get(ACCOUNTS.ADVANCES).toFixed(2),
    overpayments: get(ACCOUNTS.OVERPAYMENTS).toFixed(2),
    totalPayable: principal.plus(interest).plus(penalty).plus(fees).toFixed(2),
  };
}

/** Principal movements (for the accrual engine) derived from posted lines on the principal account. */
export async function principalEvents(db: Executor, agreementId: string, upTo?: BizDate): Promise<PrincipalEvent[]> {
  const res = rows<{ effective_date: string; category: string; net: string; reversal_of_category: string | null }>(
    await db.execute(sql`
      select e.effective_date::text as effective_date, e.category,
             (coalesce(sum(l.credit),0) - coalesce(sum(l.debit),0))::text as net,
             (select o.category from journal_entries o where o.id = e.reversal_of_id) as reversal_of_category
      from journal_lines l join journal_entries e on e.id = l.entry_id
      where l.agreement_id = ${agreementId} and l.account_code = ${ACCOUNTS.PRINCIPAL}
        ${upTo ? sql`and e.effective_date <= ${upTo}` : sql``}
      group by e.id, e.effective_date, e.category, e.reversal_of_id, e.entry_no
      order by e.effective_date, e.entry_no`),
  );
  return res
    .filter((r) => !dec(r.net).isZero())
    .map((r) => {
      const cat = r.category === "reversal" ? r.reversal_of_category ?? "adjustment" : r.category;
      const kind = cat === "capital_receipt" ? "disbursement" : cat === "capitalisation" ? "capitalisation" : cat === "repayment" ? "repayment" : "adjustment";
      return { date: r.effective_date, kind, delta: r.net } as PrincipalEvent;
    });
}

export async function trialBalance(db: Executor, opts: { asOf?: BizDate; entityId?: string; entityIds?: string[] } = {}) {
  const conds = [sql`1=1`];
  if (opts.asOf) conds.push(sql`e.effective_date <= ${opts.asOf}`);
  if (opts.entityId) conds.push(sql`l.entity_id = ${opts.entityId}`);
  if (opts.entityIds) {
    if (!opts.entityIds.length) return [];
    conds.push(sql`l.entity_id in (${sql.join(opts.entityIds.map((x) => sql`${x}`), sql`, `)})`);
  }
  const res = rows<{ account_code: string; currency: string; debit: string; credit: string }>(
    await db.execute(sql`
      select l.account_code, l.currency, coalesce(sum(l.debit),0)::text as debit, coalesce(sum(l.credit),0)::text as credit
      from journal_lines l join journal_entries e on e.id = l.entry_id
      where ${sql.join(conds, sql` and `)}
      group by l.account_code, l.currency order by l.currency, l.account_code`),
  );
  return res.map((r) => ({ ...r, name: CHART.find((c) => c.code === r.account_code)?.name ?? r.account_code }));
}

/** Integrity check: every entry balances per currency. Returns offending entry IDs. */
export async function unbalancedEntries(db: Executor): Promise<string[]> {
  const res = rows<{ entry_id: string }>(
    await db.execute(sql`select entry_id from journal_lines group by entry_id, currency having sum(debit) <> sum(credit)`),
  );
  return res.map((r) => r.entry_id);
}

export async function entryWithLines(db: Executor, entryId: string) {
  const [e] = await db.select().from(journalEntries).where(eq(journalEntries.id, entryId));
  if (!e) return null;
  const lines = await db.select().from(journalLines).where(eq(journalLines.entryId, entryId)).orderBy(asc(journalLines.accountCode));
  return { ...e, lines };
}

export async function recentEntries(db: Executor, filter: { agreementIds?: string[] | "all"; limit?: number; category?: string; asOf?: BizDate }) {
  const conds = [];
  if (filter.agreementIds && filter.agreementIds !== "all") {
    if (!filter.agreementIds.length) return [];
    conds.push(inArray(journalEntries.agreementId, filter.agreementIds));
  }
  if (filter.category) conds.push(eq(journalEntries.category, filter.category));
  if (filter.asOf) conds.push(lte(journalEntries.effectiveDate, filter.asOf));
  return db
    .select()
    .from(journalEntries)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(journalEntries.effectiveDate), desc(journalEntries.entryNo))
    .limit(filter.limit ?? 50);
}
