# Architecture

Modular monolith in one repository, deployed as a Next.js application on Vercel with managed persistent services.
Finance domain logic is framework-independent and lives below `src/domain` (pure) and `src/server` (database-aware
services). React only renders what services return.

```mermaid
flowchart LR
  subgraph Client
    B[Browser: Admin / Coordinator / Investor]
  end
  subgraph Vercel["Vercel (Node.js runtime)"]
    P[proxy.ts<br/>request id · CSP · CSRF origin]
    RSC[Server components & server actions]
    API[/api/v1 route handlers<br/>Zod · rate limit · RBAC/]
    CRON[/api/cron/daily · dispatch/]
  end
  subgraph Services["src/server (domain services)"]
    AUTH[Identity & RBAC]
    INV[Investors & assignments]
    AGR[Agreements & schedules]
    ENG[[Interest engine<br/>src/domain — pure]]
    LED[Ledger]
    PAY[Repayments & allocation]
    APR[Approvals maker-checker]
    DOC[Documents]
    COM[Communication]
    NOT[Notifications outbox]
    REP[Reports & statements]
    AUD[Audit hash-chain]
    JOB[Jobs: leases, cursors]
  end
  DB[(PostgreSQL — Neon<br/>NUMERIC money · triggers)]
  S3[(Private S3-compatible storage)]
  MAIL[Resend / WhatsApp Cloud API]

  B --> P --> RSC & API
  CRON --> JOB
  RSC & API --> Services
  AGR & PAY & JOB --> ENG
  PAY & JOB & APR --> LED
  Services --> DB
  DOC --> S3
  NOT --> MAIL
```

## Module boundaries

| Module | Files | Responsibility |
|---|---|---|
| Identity & RBAC | `server/auth.ts`, `server/rbac.ts`, `server/session.ts`, `server/crypto.ts` | Invites, passwords (scrypt), TOTP MFA, sessions, lockout, rate limits; role defaults + overrides; investor/entity/assignment scope |
| Investor records | `server/investors.ts` | Profiles (encrypted IDs/bank numbers), representatives, permitted entities, effective-dated coordinator assignments, internal notes |
| Agreements | `server/agreements.ts` | Versioned terms, lifecycle state machine, acceptance evidence, amendments, schedule persistence, rate history |
| Interest engine | `domain/interest/*` | Day counts, rate regimes, schedule generation, accrual, validation — no I/O |
| Scheduling & accruals | `server/accruals.ts`, `server/jobs.ts` | Cumulative, idempotent accrual posting; compounding; fees; default interest; daily job |
| Ledger | `server/ledger.ts` | Balanced, idempotent journal posting; reversals; balances; trial balance |
| Repayments | `server/payments.ts`, `domain/allocation.ts` | Capital receipts, repayments, allocation, waivers, adjustments, reversals, settlement |
| Approvals | `server/approvals.ts`, `server/approval-handlers.ts` | Maker-checker requests, thresholds, version checks, atomic apply |
| Documents | `server/documents.ts`, `server/storage.ts` | Signed direct uploads, sniffing, malware scan, versions, signed downloads, access log |
| Communication | `server/communication.ts` | Threads, meeting/document requests, tickets with SLA, tasks |
| Notifications | `server/notifications.ts` | Transactional outbox, preferences, channel delivery with retry |
| Reports | `server/reports.ts`, `server/statements.ts`, `server/dashboards.ts`, `server/exporters.ts` | Scoped reports, reconciled statements, KPIs, CSV/XLSX/PDF |
| Audit | `server/audit.ts` | Append-only, hash-chained audit log with redaction |

## Data model (PostgreSQL)

`src/db/schema.ts` (Drizzle) → `drizzle/*.sql` migrations. Highlights:

- **Identity:** `users`, `sessions` (hashed tokens), `invites`, `password_resets`, `login_history`, `permission_overrides`, `user_entity_access`, `investor_memberships` (corporate multi-user; rights independent of identity).
- **Relationships:** `investors`, `investor_representatives`, `investor_entities`, `coordinator_assignments` (effective_from / effective_to / ended_at), `investor_notes`.
- **Agreements:** `funding_agreements`, `agreement_versions` (immutable terms JSON + rule version), `agreement_status_history`, `rate_history`, `benchmark_rates`, `disbursements`.
- **Calculations:** `calculation_runs` (inputs, rule version, as-of, outputs), `repayment_schedules`, `schedule_instalments` (superseded, never deleted), `accruals` (unique accrual keys).
- **Ledger:** `ledger_accounts`, `journal_entries` (unique posting keys), `journal_lines` (NUMERIC(20,2); one-sided check constraint).
- **Money movement:** `payments` (unique UTR per entity), `payment_allocations`, `bank_statement_imports`, `reconciliation_items`.
- **Controls:** `approval_policies`, `approval_requests` (before/after JSON), `approval_actions` (immutable), `audit_logs` (hash chain).
- **Operations:** `documents`, `document_versions`, `document_access_logs`, `message_threads`, `messages`, `support_tickets`, `ticket_messages`, `tasks`, `outbox_events`, `notifications`, `notification_preferences`, `job_runs`, `rate_limits`, `settings`, `holidays`.

Database-level guarantees (`drizzle/0001_ledger_integrity.sql`):
- deferred constraint trigger rejects any journal entry that does not balance per currency;
- `UPDATE`/`DELETE` blocked on `journal_lines`, `audit_logs`, `approval_actions`; `journal_entries` may only gain a reversal link / reconciliation status;
- check constraints on payment and disbursement arithmetic.

## Chart of accounts (borrower's books)

| Code | Account | | Code | Account |
|---|---|---|---|---|
| 1000 | Bank | | 2160 | Fees & charges payable |
| 1200 | Prepaid interest (upfront discount) | | 2200 | Tax withheld (TDS) payable |
| 1300 | Advances paid to investors | | 4900 | Waivers & adjustments |
| 1310 | Overpayments recoverable | | 5000 | Interest expense |
| 2000 | Investor principal payable | | 5050 | Discount amortisation expense |
| 2100 | Interest payable | | 5100 | Penal interest expense |
| 2150 | Default / penal interest payable | | 5200 | Fees & charges expense |

Example postings: capital receipt `Dr 1000 (net) Dr 1200 (discount) / Cr 2000 (gross)`; accrual `Dr 5000 / Cr 2100`;
repayment `Dr 2000, 2100, 2150, 2160 / Cr 1000 (cash) Cr 2200 (TDS)`; capitalisation `Dr 2100 / Cr 2000`.

## Request flow and authorisation

1. `src/proxy.ts` assigns `x-request-id`, sets CSP, blocks cross-origin writes to `/api/v1`.
2. Pages call `requireActor(role)`: resolves the session cookie, enforces MFA, reloads role, overrides and scope **from the database on every request** (revocation is immediate).
3. Services take `(db, actor, input)` and enforce permission + scope themselves (`assertInvestorAccess`, `assertAgreementAccess`, `investorScope`). Out-of-scope records return *not found* to avoid disclosing existence.
4. Mutations run in a transaction; financial changes go through approval handlers that verify the target version, post balanced journals, emit outbox events and write the audit chain atomically.

## Background processing

`/api/cron/daily` (Vercel Cron, 00:30 IST) → `runDailyJob`: claims `(job, business_date)` with a lease, iterates live
agreements in bounded batches with a persisted cursor (resumes if the time budget ends), and per agreement in its own
transaction: accrue to the business date, post due fees, refresh instalment status, post default interest, derive
lifecycle status, emit reminders keyed by unique event keys. `/api/cron/dispatch` fans out the outbox and delivers
queued email/WhatsApp with exponential backoff and dead-lettering. Missed days are caught up because accruals are
cumulative from each agreement's `last_accrual_date`.
