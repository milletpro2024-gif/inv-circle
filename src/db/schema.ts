/**
 * Investors Circle relational schema (PostgreSQL).
 * - UUID primary keys, UTC timestamps (timestamptz) plus separate business dates (date)
 * - NUMERIC for every monetary amount and rate; values travel as decimal strings
 * - Posted ledger rows, audit logs and approval actions are append-only (enforced by triggers)
 */
import { sql } from "drizzle-orm";
import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  bigserial,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();
const money = (name: string) => numeric(name, { precision: 20, scale: 2 });
const precise = (name: string) => numeric(name, { precision: 30, scale: 10 });
const rate = (name: string) => numeric(name, { precision: 18, scale: 10 });
const bizDate = (name: string) => date(name, { mode: "string" });
const ts = (name: string) => timestamp(name, { withTimezone: true });

// ───────────────────────────── Identity & access ─────────────────────────────

export const businessEntities = pgTable("business_entities", {
  id: id(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  kind: text("kind").notNull().default("company"), // company | division
  parentId: uuid("parent_id"),
  baseCurrency: text("base_currency").notNull().default("INR"),
  registrationNo: text("registration_no"),
  status: text("status").notNull().default("active"),
  createdAt: createdAt(),
});

export const users = pgTable(
  "users",
  {
    id: id(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    phone: text("phone"),
    role: text("role").notNull(), // admin | coordinator | user
    status: text("status").notNull().default("invited"), // invited | active | locked | deactivated
    passwordHash: text("password_hash"),
    allEntities: boolean("all_entities").notNull().default(false),
    mfaEnabled: boolean("mfa_enabled").notNull().default(false),
    mfaSecretEnc: text("mfa_secret_enc"),
    mfaRequired: boolean("mfa_required").notNull().default(false),
    emailVerifiedAt: ts("email_verified_at"),
    failedLogins: integer("failed_logins").notNull().default(0),
    lockedUntil: ts("locked_until"),
    lastLoginAt: ts("last_login_at"),
    title: text("title"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("users_email_uq").on(sql`lower(${t.email})`)],
);

export const userEntityAccess = pgTable(
  "user_entity_access",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id),
    entityId: uuid("entity_id").notNull().references(() => businessEntities.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("uea_uq").on(t.userId, t.entityId)],
);

export const permissionOverrides = pgTable(
  "permission_overrides",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id),
    permission: text("permission").notNull(),
    effect: text("effect").notNull(), // grant | deny
    reason: text("reason"),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("perm_override_uq").on(t.userId, t.permission)],
);

export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    tokenHash: text("token_hash").notNull().unique(),
    userId: uuid("user_id").notNull().references(() => users.id),
    mfaVerified: boolean("mfa_verified").notNull().default(false),
    ip: text("ip"),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const invites = pgTable("invites", {
  id: id(),
  tokenHash: text("token_hash").notNull().unique(),
  email: text("email").notNull(),
  userId: uuid("user_id").notNull().references(() => users.id),
  invitedBy: uuid("invited_by").references(() => users.id),
  expiresAt: ts("expires_at").notNull(),
  acceptedAt: ts("accepted_at"),
  revokedAt: ts("revoked_at"),
  createdAt: createdAt(),
});

export const passwordResets = pgTable("password_resets", {
  id: id(),
  tokenHash: text("token_hash").notNull().unique(),
  userId: uuid("user_id").notNull().references(() => users.id),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  createdAt: createdAt(),
});

export const loginHistory = pgTable(
  "login_history",
  {
    id: id(),
    userId: uuid("user_id").references(() => users.id),
    email: text("email").notNull(),
    success: boolean("success").notNull(),
    reason: text("reason"),
    ip: text("ip"),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
  },
  (t) => [index("login_history_user_idx").on(t.userId, t.createdAt)],
);

export const rateLimits = pgTable("rate_limits", {
  key: text("key").primaryKey(),
  windowStart: ts("window_start").notNull(),
  count: integer("count").notNull().default(0),
});

export const counters = pgTable("counters", {
  name: text("name").primaryKey(),
  value: integer("value").notNull().default(0),
});

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedBy: uuid("updated_by"),
  updatedAt: updatedAt(),
});

export const holidays = pgTable(
  "holidays",
  {
    id: id(),
    calendar: text("calendar").notNull().default("IN"),
    date: bizDate("date").notNull(),
    name: text("name").notNull(),
  },
  (t) => [uniqueIndex("holidays_uq").on(t.calendar, t.date)],
);

export const savedViews = pgTable("saved_views", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id),
  page: text("page").notNull(),
  name: text("name").notNull(),
  query: text("query").notNull(),
  createdAt: createdAt(),
});

// ───────────────────────────── Investors & coordinators ─────────────────────────────

export const investors = pgTable(
  "investors",
  {
    id: id(),
    code: text("code").notNull().unique(),
    kind: text("kind").notNull(), // individual | corporate
    legalName: text("legal_name").notNull(),
    organisation: text("organisation"),
    email: text("email").notNull(),
    phone: text("phone"),
    address: jsonb("address").$type<{ line1?: string | null; line2?: string | null; city?: string | null; state?: string | null; postcode?: string | null; country?: string | null }>(),
    idType: text("id_type"),
    idNumberEnc: text("id_number_enc"),
    idNumberLast4: text("id_number_last4"),
    bankName: text("bank_name"),
    bankIfsc: text("bank_ifsc"),
    bankAccountEnc: text("bank_account_enc"),
    bankAccountLast4: text("bank_account_last4"),
    onboardingDate: bizDate("onboarding_date"),
    status: text("status").notNull().default("draft"), // draft | pending_approval | active | on_hold | inactive | closed
    defaultCurrency: text("default_currency").notNull().default("INR"),
    createdBy: uuid("created_by").references(() => users.id),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("investors_status_idx").on(t.status), index("investors_name_idx").on(t.legalName)],
);

export const investorRepresentatives = pgTable("investor_representatives", {
  id: id(),
  investorId: uuid("investor_id").notNull().references(() => investors.id),
  name: text("name").notNull(),
  designation: text("designation"),
  email: text("email"),
  phone: text("phone"),
  isAuthorisedSignatory: boolean("is_authorised_signatory").notNull().default(false),
  createdAt: createdAt(),
});

export const investorEntities = pgTable(
  "investor_entities",
  {
    id: id(),
    investorId: uuid("investor_id").notNull().references(() => investors.id),
    entityId: uuid("entity_id").notNull().references(() => businessEntities.id),
  },
  (t) => [uniqueIndex("investor_entities_uq").on(t.investorId, t.entityId)],
);

/** Corporate investors may have several user logins; membership rights are independent of identity. */
export const investorMemberships = pgTable(
  "investor_memberships",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id),
    investorId: uuid("investor_id").notNull().references(() => investors.id),
    membershipRole: text("membership_role").notNull().default("owner"), // owner | signatory | viewer
    canUpload: boolean("can_upload").notNull().default(true),
    canMessage: boolean("can_message").notNull().default(true),
    canViewStatements: boolean("can_view_statements").notNull().default(true),
    status: text("status").notNull().default("active"), // active | revoked
    createdAt: createdAt(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [uniqueIndex("membership_uq").on(t.userId, t.investorId), index("membership_investor_idx").on(t.investorId)],
);

export const coordinatorAssignments = pgTable(
  "coordinator_assignments",
  {
    id: id(),
    investorId: uuid("investor_id").notNull().references(() => investors.id),
    coordinatorId: uuid("coordinator_id").notNull().references(() => users.id),
    assignmentRole: text("assignment_role").notNull(), // primary | secondary | temporary
    effectiveFrom: bizDate("effective_from").notNull(),
    effectiveTo: bizDate("effective_to"), // exclusive
    reason: text("reason"),
    assignedBy: uuid("assigned_by").references(() => users.id),
    createdAt: createdAt(),
    endedAt: ts("ended_at"),
  },
  (t) => [index("ca_coord_idx").on(t.coordinatorId), index("ca_investor_idx").on(t.investorId)],
);

export const investorNotes = pgTable(
  "investor_notes",
  {
    id: id(),
    investorId: uuid("investor_id").notNull().references(() => investors.id),
    authorId: uuid("author_id").notNull().references(() => users.id),
    kind: text("kind").notNull().default("internal_note"), // internal_note | meeting_minutes | contact_log
    body: text("body").notNull(),
    contactAt: ts("contact_at"),
    createdAt: createdAt(),
  },
  (t) => [index("notes_investor_idx").on(t.investorId)],
);

// ───────────────────────────── Agreements & interest ─────────────────────────────

export const fundingAgreements = pgTable(
  "funding_agreements",
  {
    id: id(),
    code: text("code").notNull().unique(),
    investorId: uuid("investor_id").notNull().references(() => investors.id),
    entityId: uuid("entity_id").notNull().references(() => businessEntities.id),
    currency: text("currency").notNull(),
    purpose: text("purpose"),
    facilityAmount: money("facility_amount").notNull(),
    status: text("status").notNull().default("draft"),
    currentVersionId: uuid("current_version_id"),
    startDate: bizDate("start_date"),
    maturityDate: bizDate("maturity_date"),
    createdBy: uuid("created_by").references(() => users.id),
    version: integer("version").notNull().default(1),
    lastAccrualDate: bizDate("last_accrual_date"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("agreements_investor_idx").on(t.investorId),
    index("agreements_entity_idx").on(t.entityId),
    index("agreements_status_idx").on(t.status),
  ],
);

export const agreementVersions = pgTable(
  "agreement_versions",
  {
    id: id(),
    agreementId: uuid("agreement_id").notNull().references(() => fundingAgreements.id),
    versionNo: integer("version_no").notNull(),
    effectiveFrom: bizDate("effective_from").notNull(),
    terms: jsonb("terms").notNull(),
    status: text("status").notNull().default("draft"), // draft | pending_approval | approved | superseded | rejected
    changeKind: text("change_kind").notNull().default("original"), // original | amendment | rate_revision | extension | renewal | restructure
    changeReason: text("change_reason"),
    ruleVersion: text("rule_version").notNull(),
    createdBy: uuid("created_by").references(() => users.id),
    approvedBy: uuid("approved_by").references(() => users.id),
    approvedAt: ts("approved_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("agreement_versions_uq").on(t.agreementId, t.versionNo)],
);

export const agreementStatusHistory = pgTable("agreement_status_history", {
  id: id(),
  agreementId: uuid("agreement_id").notNull().references(() => fundingAgreements.id),
  fromStatus: text("from_status"),
  toStatus: text("to_status").notNull(),
  reason: text("reason"),
  actorId: uuid("actor_id").references(() => users.id),
  createdAt: createdAt(),
});

export const benchmarkRates = pgTable(
  "benchmark_rates",
  {
    id: id(),
    benchmark: text("benchmark").notNull(),
    effectiveFrom: bizDate("effective_from").notNull(),
    rate: rate("rate").notNull(),
    source: text("source"),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("benchmark_uq").on(t.benchmark, t.effectiveFrom)],
);

export const rateHistory = pgTable(
  "rate_history",
  {
    id: id(),
    agreementId: uuid("agreement_id").notNull().references(() => fundingAgreements.id),
    agreementVersionId: uuid("agreement_version_id").references(() => agreementVersions.id),
    effectiveFrom: bizDate("effective_from").notNull(),
    annualRate: rate("annual_rate").notNull(),
    benchmark: text("benchmark"),
    benchmarkRate: rate("benchmark_rate"),
    spread: rate("spread"),
    source: text("source"),
    reason: text("reason"),
    createdAt: createdAt(),
  },
  (t) => [index("rate_history_agreement_idx").on(t.agreementId, t.effectiveFrom)],
);

export const disbursements = pgTable(
  "disbursements",
  {
    id: id(),
    agreementId: uuid("agreement_id").notNull().references(() => fundingAgreements.id),
    trancheRef: text("tranche_ref").notNull(),
    grossAmount: money("gross_amount").notNull(),
    discountAmount: money("discount_amount").notNull().default("0"),
    netAmount: money("net_amount").notNull(),
    valueDate: bizDate("value_date").notNull(),
    bankReference: text("bank_reference"),
    status: text("status").notNull().default("pending_approval"), // pending_approval | posted | rejected | reversed
    journalEntryId: uuid("journal_entry_id"),
    approvalRequestId: uuid("approval_request_id"),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index("disb_agreement_idx").on(t.agreementId)],
);

export const calculationRuns = pgTable(
  "calculation_runs",
  {
    id: id(),
    agreementId: uuid("agreement_id").references(() => fundingAgreements.id),
    kind: text("kind").notNull(), // schedule | accrual | projection | settlement_preview
    ruleVersion: text("rule_version").notNull(),
    asOf: bizDate("as_of").notNull(),
    inputs: jsonb("inputs").notNull(),
    outputs: jsonb("outputs").notNull(),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
  },
  (t) => [index("calc_runs_agreement_idx").on(t.agreementId, t.createdAt)],
);

export const repaymentSchedules = pgTable(
  "repayment_schedules",
  {
    id: id(),
    agreementId: uuid("agreement_id").notNull().references(() => fundingAgreements.id),
    agreementVersionId: uuid("agreement_version_id").notNull().references(() => agreementVersions.id),
    calculationRunId: uuid("calculation_run_id").references(() => calculationRuns.id),
    isCurrent: boolean("is_current").notNull().default(true),
    generatedFrom: bizDate("generated_from").notNull(),
    summary: jsonb("summary").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("schedules_agreement_idx").on(t.agreementId, t.isCurrent)],
);

export const scheduleInstalments = pgTable(
  "schedule_instalments",
  {
    id: id(),
    scheduleId: uuid("schedule_id").notNull().references(() => repaymentSchedules.id),
    agreementId: uuid("agreement_id").notNull().references(() => fundingAgreements.id),
    seq: integer("seq").notNull(),
    periodStart: bizDate("period_start").notNull(),
    periodEnd: bizDate("period_end").notNull(),
    dueDate: bizDate("due_date").notNull(),
    openingPrincipal: money("opening_principal").notNull(),
    principalDue: money("principal_due").notNull(),
    interestDue: money("interest_due").notNull(),
    feesDue: money("fees_due").notNull().default("0"),
    totalDue: money("total_due").notNull(),
    closingPrincipal: money("closing_principal").notNull(),
    rate: rate("rate").notNull(),
    principalPaid: money("principal_paid").notNull().default("0"),
    interestPaid: money("interest_paid").notNull().default("0"),
    feesPaid: money("fees_paid").notNull().default("0"),
    waived: money("waived").notNull().default("0"),
    status: text("status").notNull().default("upcoming"), // upcoming | due | partially_paid | paid | overdue | waived
    preserved: boolean("preserved").notNull().default(false),
    breakdown: jsonb("breakdown"),
  },
  (t) => [index("instalments_agreement_due_idx").on(t.agreementId, t.dueDate), index("instalments_schedule_idx").on(t.scheduleId)],
);

export const accruals = pgTable(
  "accruals",
  {
    id: id(),
    agreementId: uuid("agreement_id").notNull().references(() => fundingAgreements.id),
    accrualKey: text("accrual_key").notNull().unique(),
    kind: text("kind").notNull().default("interest"), // interest | discount_amortisation | penalty | compounding
    periodStart: bizDate("period_start").notNull(),
    periodEnd: bizDate("period_end").notNull(),
    preciseAmount: precise("precise_amount").notNull(),
    postedAmount: money("posted_amount").notNull(),
    breakdown: jsonb("breakdown").notNull(),
    calculationRunId: uuid("calculation_run_id").references(() => calculationRuns.id),
    journalEntryId: uuid("journal_entry_id"),
    createdAt: createdAt(),
  },
  (t) => [index("accruals_agreement_idx").on(t.agreementId, t.periodEnd)],
);

// ───────────────────────────── Ledger ─────────────────────────────

export const ledgerAccounts = pgTable("ledger_accounts", {
  id: id(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  type: text("type").notNull(), // asset | liability | expense | income | equity
  normalBalance: text("normal_balance").notNull(), // debit | credit
  isSystem: boolean("is_system").notNull().default(true),
});

export const journalEntries = pgTable(
  "journal_entries",
  {
    id: id(),
    entryNo: bigserial("entry_no", { mode: "number" }).notNull(),
    postingKey: text("posting_key").notNull().unique(),
    entityId: uuid("entity_id").notNull().references(() => businessEntities.id),
    agreementId: uuid("agreement_id").references(() => fundingAgreements.id),
    investorId: uuid("investor_id").references(() => investors.id),
    currency: text("currency").notNull(),
    category: text("category").notNull(),
    effectiveDate: bizDate("effective_date").notNull(),
    postingDate: bizDate("posting_date").notNull(),
    description: text("description").notNull(),
    paymentMethod: text("payment_method"),
    reference: text("reference"),
    proofDocumentId: uuid("proof_document_id"),
    reversalOfId: uuid("reversal_of_id"),
    reversedById: uuid("reversed_by_id"),
    approvalRequestId: uuid("approval_request_id"),
    calculationRunId: uuid("calculation_run_id"),
    initiatorId: uuid("initiator_id"),
    checkerId: uuid("checker_id"),
    reconciliationStatus: text("reconciliation_status").notNull().default("not_applicable"), // not_applicable | unreconciled | matched | exception
    createdAt: createdAt(),
  },
  (t) => [
    index("je_agreement_idx").on(t.agreementId, t.effectiveDate),
    index("je_investor_idx").on(t.investorId),
    index("je_category_idx").on(t.category),
    index("je_effective_idx").on(t.effectiveDate),
  ],
);

export const journalLines = pgTable(
  "journal_lines",
  {
    id: id(),
    entryId: uuid("entry_id").notNull().references(() => journalEntries.id),
    accountCode: text("account_code").notNull().references(() => ledgerAccounts.code),
    currency: text("currency").notNull(),
    debit: money("debit").notNull().default("0"),
    credit: money("credit").notNull().default("0"),
    agreementId: uuid("agreement_id").references(() => fundingAgreements.id),
    investorId: uuid("investor_id").references(() => investors.id),
    entityId: uuid("entity_id").notNull().references(() => businessEntities.id),
    memo: text("memo"),
  },
  (t) => [index("jl_entry_idx").on(t.entryId), index("jl_agreement_account_idx").on(t.agreementId, t.accountCode)],
);

// ───────────────────────────── Payments & reconciliation ─────────────────────────────

export const payments = pgTable(
  "payments",
  {
    id: id(),
    code: text("code").notNull().unique(),
    agreementId: uuid("agreement_id").notNull().references(() => fundingAgreements.id),
    investorId: uuid("investor_id").notNull().references(() => investors.id),
    entityId: uuid("entity_id").notNull().references(() => businessEntities.id),
    currency: text("currency").notNull(),
    kind: text("kind").notNull().default("repayment"), // repayment | refund_received
    paymentDate: bizDate("payment_date").notNull(),
    cashAmount: money("cash_amount").notNull(),
    tdsAmount: money("tds_amount").notNull().default("0"),
    grossAmount: money("gross_amount").notNull(),
    method: text("method").notNull(), // neft | rtgs | imps | upi | cheque | other
    utr: text("utr"),
    proofDocumentId: uuid("proof_document_id"),
    instalmentId: uuid("instalment_id"),
    notes: text("notes"),
    status: text("status").notNull().default("pending_approval"), // draft | pending_approval | posted | rejected | reversed
    isBackdated: boolean("is_backdated").notNull().default(false),
    submittedBy: uuid("submitted_by").references(() => users.id),
    approvalRequestId: uuid("approval_request_id"),
    journalEntryId: uuid("journal_entry_id"),
    reconciliationStatus: text("reconciliation_status").notNull().default("unreconciled"),
    excessTreatment: text("excess_treatment").notNull().default("advance"), // advance | refund
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    postedAt: ts("posted_at"),
  },
  (t) => [
    index("payments_agreement_idx").on(t.agreementId, t.paymentDate),
    uniqueIndex("payments_utr_uq").on(t.entityId, t.utr).where(sql`${t.utr} is not null and ${t.status} not in ('rejected','reversed')`),
  ],
);

export const paymentAllocations = pgTable(
  "payment_allocations",
  {
    id: id(),
    paymentId: uuid("payment_id").notNull().references(() => payments.id),
    instalmentId: uuid("instalment_id").references(() => scheduleInstalments.id),
    component: text("component").notNull(), // fees | penalty | interest | principal | tds | advance | overpayment
    amount: money("amount").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("alloc_payment_idx").on(t.paymentId)],
);

export const bankStatementImports = pgTable("bank_statement_imports", {
  id: id(),
  entityId: uuid("entity_id").notNull().references(() => businessEntities.id),
  filename: text("filename").notNull(),
  rowCount: integer("row_count").notNull(),
  acceptedCount: integer("accepted_count").notNull(),
  rejectedRows: jsonb("rejected_rows").notNull(),
  importedBy: uuid("imported_by").references(() => users.id),
  createdAt: createdAt(),
});

export const reconciliationItems = pgTable(
  "reconciliation_items",
  {
    id: id(),
    importId: uuid("import_id").notNull().references(() => bankStatementImports.id),
    entityId: uuid("entity_id").notNull().references(() => businessEntities.id),
    rowNo: integer("row_no").notNull(),
    txnDate: bizDate("txn_date").notNull(),
    direction: text("direction").notNull(), // debit | credit
    amount: money("amount").notNull(),
    currency: text("currency").notNull().default("INR"),
    reference: text("reference"),
    description: text("description"),
    status: text("status").notNull().default("unmatched"), // unmatched | matched | partial | split | ignored
    matchedAmount: money("matched_amount").notNull().default("0"),
    matches: jsonb("matches").$type<{ type: "payment" | "disbursement"; id: string; amount: string }[]>().notNull().default([]),
    reviewedBy: uuid("reviewed_by"),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [index("recon_status_idx").on(t.entityId, t.status)],
);

// ───────────────────────────── Approvals ─────────────────────────────

export const approvalPolicies = pgTable("approval_policies", {
  id: id(),
  action: text("action").notNull(),
  entityId: uuid("entity_id").references(() => businessEntities.id),
  minAmount: money("min_amount").notNull().default("0"),
  requiredApprovals: integer("required_approvals").notNull().default(1),
  checkerPermission: text("checker_permission").notNull().default("approvals.decide"),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
});

export const approvalRequests = pgTable(
  "approval_requests",
  {
    id: id(),
    code: text("code").notNull().unique(),
    action: text("action").notNull(),
    status: text("status").notNull().default("pending"), // pending | approved | rejected | cancelled | applied | failed
    entityId: uuid("entity_id").references(() => businessEntities.id),
    investorId: uuid("investor_id").references(() => investors.id),
    agreementId: uuid("agreement_id").references(() => fundingAgreements.id),
    targetType: text("target_type").notNull(),
    targetId: uuid("target_id"),
    targetVersion: integer("target_version"),
    amount: money("amount"),
    currency: text("currency"),
    before: jsonb("before"),
    after: jsonb("after").notNull(),
    reason: text("reason").notNull(),
    proofDocumentIds: jsonb("proof_document_ids").$type<string[]>().notNull().default([]),
    requiredApprovals: integer("required_approvals").notNull().default(1),
    approvalsCount: integer("approvals_count").notNull().default(0),
    makerId: uuid("maker_id").notNull().references(() => users.id),
    requestVersion: integer("request_version").notNull().default(1),
    resubmissionOf: uuid("resubmission_of"),
    applyError: text("apply_error"),
    createdAt: createdAt(),
    decidedAt: ts("decided_at"),
  },
  (t) => [index("approvals_status_idx").on(t.status, t.createdAt), index("approvals_investor_idx").on(t.investorId)],
);

export const approvalActions = pgTable("approval_actions", {
  id: id(),
  requestId: uuid("request_id").notNull().references(() => approvalRequests.id),
  actorId: uuid("actor_id").notNull().references(() => users.id),
  decision: text("decision").notNull(), // submit | approve | reject | cancel | resubmit | apply_failed
  comment: text("comment"),
  step: integer("step").notNull().default(1),
  createdAt: createdAt(),
});

// ───────────────────────────── Documents ─────────────────────────────

export const documents = pgTable(
  "documents",
  {
    id: id(),
    investorId: uuid("investor_id").references(() => investors.id),
    agreementId: uuid("agreement_id").references(() => fundingAgreements.id),
    category: text("category").notNull(),
    title: text("title").notNull(),
    visibility: text("visibility").notNull().default("investor"), // investor | internal
    currentVersionNo: integer("current_version_no").notNull().default(0),
    expiresOn: bizDate("expires_on"),
    status: text("status").notNull().default("pending_upload"), // pending_upload | active | quarantined | archived
    signedChecksum: text("signed_checksum"),
    acceptanceEvidence: jsonb("acceptance_evidence"),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("documents_investor_idx").on(t.investorId), index("documents_agreement_idx").on(t.agreementId)],
);

export const documentVersions = pgTable(
  "document_versions",
  {
    id: id(),
    documentId: uuid("document_id").notNull().references(() => documents.id),
    versionNo: integer("version_no").notNull(),
    storageKey: text("storage_key").notNull(),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256"),
    scanStatus: text("scan_status").notNull().default("pending"), // pending | clean | infected | failed
    status: text("status").notNull().default("pending"), // pending | active | rejected
    uploadedBy: uuid("uploaded_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("doc_versions_uq").on(t.documentId, t.versionNo)],
);

export const documentAccessLogs = pgTable("document_access_logs", {
  id: id(),
  documentId: uuid("document_id").notNull().references(() => documents.id),
  versionId: uuid("version_id"),
  userId: uuid("user_id").notNull().references(() => users.id),
  action: text("action").notNull(), // view | download | upload | delete
  ip: text("ip"),
  createdAt: createdAt(),
});

// ───────────────────────────── Communication ─────────────────────────────

export const messageThreads = pgTable(
  "message_threads",
  {
    id: id(),
    investorId: uuid("investor_id").notNull().references(() => investors.id),
    kind: text("kind").notNull().default("message"), // message | meeting_request | clarification | document_request
    subject: text("subject").notNull(),
    status: text("status").notNull().default("open"), // open | closed
    createdBy: uuid("created_by").notNull().references(() => users.id),
    meetingAt: ts("meeting_at"),
    lastMessageAt: ts("last_message_at").notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [index("threads_investor_idx").on(t.investorId, t.lastMessageAt)],
);

export const messages = pgTable(
  "messages",
  {
    id: id(),
    threadId: uuid("thread_id").notNull().references(() => messageThreads.id),
    authorId: uuid("author_id").notNull().references(() => users.id),
    body: text("body").notNull(),
    internal: boolean("internal").notNull().default(false),
    attachmentDocumentId: uuid("attachment_document_id"),
    createdAt: createdAt(),
  },
  (t) => [index("messages_thread_idx").on(t.threadId, t.createdAt)],
);

export const supportTickets = pgTable(
  "support_tickets",
  {
    id: id(),
    code: text("code").notNull().unique(),
    investorId: uuid("investor_id").notNull().references(() => investors.id),
    category: text("category").notNull(), // statement | payment | agreement | documents | account | other
    priority: text("priority").notNull().default("normal"), // low | normal | high | urgent
    status: text("status").notNull().default("open"), // open | in_progress | awaiting_user | resolved | closed
    subject: text("subject").notNull(),
    assignedTo: uuid("assigned_to").references(() => users.id),
    createdBy: uuid("created_by").notNull().references(() => users.id),
    slaDueAt: ts("sla_due_at").notNull(),
    escalatedAt: ts("escalated_at"),
    resolvedAt: ts("resolved_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("tickets_investor_idx").on(t.investorId), index("tickets_status_idx").on(t.status, t.slaDueAt)],
);

export const ticketMessages = pgTable("ticket_messages", {
  id: id(),
  ticketId: uuid("ticket_id").notNull().references(() => supportTickets.id),
  authorId: uuid("author_id").notNull().references(() => users.id),
  body: text("body").notNull(),
  internal: boolean("internal").notNull().default(false),
  attachmentDocumentId: uuid("attachment_document_id"),
  createdAt: createdAt(),
});

export const tasks = pgTable(
  "tasks",
  {
    id: id(),
    investorId: uuid("investor_id").references(() => investors.id),
    agreementId: uuid("agreement_id").references(() => fundingAgreements.id),
    ownerId: uuid("owner_id").notNull().references(() => users.id),
    createdBy: uuid("created_by").notNull().references(() => users.id),
    kind: text("kind").notNull().default("task"), // task | follow_up | reminder | document_request
    title: text("title").notNull(),
    detail: text("detail"),
    status: text("status").notNull().default("open"), // open | in_progress | done | cancelled
    dueDate: bizDate("due_date"),
    completedAt: ts("completed_at"),
    createdAt: createdAt(),
  },
  (t) => [index("tasks_owner_idx").on(t.ownerId, t.status)],
);

// ───────────────────────────── Notifications, jobs, audit ─────────────────────────────

export const outboxEvents = pgTable(
  "outbox_events",
  {
    id: id(),
    eventKey: text("event_key").notNull().unique(),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    status: text("status").notNull().default("pending"), // pending | processing | done | failed | dead
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    lockedUntil: ts("locked_until"),
    lastError: text("last_error"),
    createdAt: createdAt(),
    processedAt: ts("processed_at"),
  },
  (t) => [index("outbox_status_idx").on(t.status, t.nextAttemptAt)],
);

export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id),
    eventKey: text("event_key").notNull(),
    channel: text("channel").notNull(), // in_app | email | whatsapp | sms
    template: text("template").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    link: text("link"),
    status: text("status").notNull().default("queued"), // queued | sent | delivered | failed | skipped
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    providerId: text("provider_id"),
    lastError: text("last_error"),
    readAt: ts("read_at"),
    createdAt: createdAt(),
    sentAt: ts("sent_at"),
  },
  (t) => [uniqueIndex("notifications_uq").on(t.eventKey, t.userId, t.channel), index("notifications_user_idx").on(t.userId, t.createdAt)],
);

export const notificationPreferences = pgTable(
  "notification_preferences",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id),
    eventType: text("event_type").notNull(),
    channel: text("channel").notNull(),
    enabled: boolean("enabled").notNull(),
  },
  (t) => [uniqueIndex("notif_pref_uq").on(t.userId, t.eventType, t.channel)],
);

export const jobRuns = pgTable(
  "job_runs",
  {
    id: id(),
    job: text("job").notNull(),
    runKey: text("run_key").notNull(),
    businessDate: bizDate("business_date").notNull(),
    status: text("status").notNull().default("running"), // running | succeeded | partial | failed | dead
    attempts: integer("attempts").notNull().default(1),
    cursor: text("cursor"),
    processed: integer("processed").notNull().default(0),
    leaseUntil: ts("lease_until"),
    lockedBy: text("locked_by"),
    error: text("error"),
    detail: jsonb("detail"),
    triggeredBy: text("triggered_by").notNull().default("schedule"),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
  },
  (t) => [uniqueIndex("job_runs_uq").on(t.job, t.runKey)],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    actorId: uuid("actor_id"),
    actorRole: text("actor_role"),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    investorId: uuid("investor_id"),
    changes: jsonb("changes"),
    approvalRequestId: uuid("approval_request_id"),
    reason: text("reason"),
    ip: text("ip"),
    userAgent: text("user_agent"),
    requestId: text("request_id"),
    prevHash: text("prev_hash"),
    hash: text("hash").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("audit_target_idx").on(t.targetType, t.targetId), index("audit_actor_idx").on(t.actorId, t.createdAt)],
);
