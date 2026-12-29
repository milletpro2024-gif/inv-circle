# Handover

Status as of 29/12/2026: all six delivery phases implemented and verified locally. Not yet deployed to Vercel
(requires your Vercel, Neon and storage accounts — see OPERATIONS.md).

## Deliverables checklist

| Item | Location / status |
|---|---|
| Source code | this repository (Next.js 16, React 19, TypeScript strict, Drizzle, Tailwind 4, Recharts) |
| Setup guide | README.md |
| Architecture diagram & module docs | docs/ARCHITECTURE.md |
| Database schema & migrations | `src/db/schema.ts`, `drizzle/0000_init.sql`, `drizzle/0001_ledger_integrity.sql` |
| Seed data (fictional investors only) | `scripts/seed.ts` (`npm run setup`) |
| API contracts | `GET /api/v1/openapi`, `src/server/openapi.ts` |
| Calculation specification & fixtures | docs/CALCULATIONS.md, `tests/interest-engine.test.ts` |
| Test suites & results | `npm test` → **4 files, 90 tests passing** (engine fixtures, property tests, workflow, integrity/security); Playwright e2e in `e2e/` (desktop + mobile) |
| Environment inventory (placeholders only) | `.env.example` |
| Deployment instructions, rollback & recovery runbook | docs/OPERATIONS.md, `vercel.json`, `.github/workflows/ci.yml` |
| Security model | docs/SECURITY.md |
| First-admin bootstrap | `scripts/create-admin.ts` |
| Monitoring | `/api/health`, command-centre issue flags, `job_runs`, Settings → Jobs & delivery; connect Vercel log drains/Sentry |
| Test credentials | generated per seed into `.data/demo-credentials.txt` (git-ignored) — share only through an approved private channel |

## Production acceptance gates

| Gate | How it is met / verified |
|---|---|
| All posted ledger entries balance | App check + deferred DB constraint trigger; Ledger → Integrity checks; `unbalancedEntries` test |
| Sample agreements reconcile to independently verified schedules | Spec fixtures (₹12,000 · ₹12,682.50 · ₹8,884.88) automated; statements reconcile to ledger (`reconciled` flag + test across windows). **Business sign-off on sample agreements still required.** |
| Historical statements reproducible | Statements derive from immutable journal lines by effective date; corrections are reversals/adjustments; accruals are cumulative and keyed |
| Users see only own accounts; coordinators only assigned; maker-checker enforced | Server-side scope on every path; tests probe cross-investor IDs on API, pages, schedules, statements, exports, documents; self-approval returns 403; verified manually in the browser for all three roles |
| Original responsive design following the visual direction | Midnight navy / indigo surfaces / cyan accents, card grid, compact sidebar, large KPIs, interactive charts with tooltips, legends, time filters, table view and drill-down; mobile card tables (verified at 375 px) |
| Clear success/error states for every action | `ActionForm` inline errors, success messages, review step for sensitive submissions, unsaved-change guard; empty, permission-denied (404/redirect) and error states |
| No hardcoded production secrets, exposed identifiers or sample balances | Secrets from env only (production refuses dev fallbacks); demo data only via seed (refuses production); masked identifiers |
| Background processing recovers from duplicate events and missed schedules without duplicate posting | Unique posting/accrual/event keys, job leases + cursors, cumulative catch-up; tests for duplicate events, reruns, catch-up, failed-run recovery |
| Business owner approval & staging verification | **Pending — your action** |

## Measured performance (local, production build)

Production build (`next start`) on a Windows laptop with the embedded single-connection PGlite database and the seeded
demo (10 agreements, 41 payments, ~260 journal entries), median of 5 warm requests:

| Page / endpoint | Median | Max |
|---|---|---|
| Admin command centre | 131 ms | 161 ms |
| Admin ledger | 117 ms | 143 ms |
| Approvals (all) | 88 ms | 120 ms |
| Agreements / investors lists | 42–51 ms | 59 ms |
| Journal report | 54 ms | 61 ms |
| Coordinator overview | 46 ms | 64 ms |
| `GET /api/v1/agreements` | 24 ms | 25 ms |
| 20 concurrent command-centre loads | 1.14 s total, 20/20 OK | |

The 1,000-concurrent-user / p95 < 2 s target must be benchmarked on staging (Vercel + Neon pooled) with an agreed
traffic mix — not measurable meaningfully on a laptop with an embedded database. Recommended: k6 or Artillery against
staging; watch Neon connection count and function duration.

## Known limitations & assumptions

- **Not deployed**: Vercel project, Neon database, S3 bucket, Resend and WhatsApp accounts must be created and configured.
- **Email/WhatsApp** use provider REST APIs and are untested against live providers; without keys email is logged to the console and WhatsApp/SMS are skipped. SMS has no provider wired.
- **Malware scanning** uses built-in heuristics (EICAR, executables, scripts in PDFs) plus an optional ClamAV-compatible endpoint (`MALWARE_SCAN_URL`); configure a real scanner for production.
- **E-signature**: click-through acceptance with SHA-256 checksum and evidence, or admin-recorded offline signature. No third-party e-signature integration yet.
- **Bank reconciliation** imports CSV statements (date, description, reference, debit, credit); no direct bank feed. Matching is by UTR + amount; other matches are manual.
- **Floating-rate resets** are stored in the agreement terms and benchmark history; applying a new benchmark to an agreement is done through a rate-revision amendment (maker-checker), not automatically.
- **Default interest** accrues on unpaid overdue instalment amounts (principal + interest) after the grace period, simple, using the agreement's day count. Confirm this matches your contracts.
- **Interest after an adjusted due date**: when a due date moves by business-day rule and payment is made on the adjusted date, interest accrues to the actual payment date (contractual practice varies — confirm).
- **TDS** is recorded as entered per payment; the system does not compute statutory withholding rates or generate Form 16A — certificates are uploaded as documents.
- **Multi-currency**: amounts are kept and reported per currency; no FX conversion or cross-currency totals (by design).
- **Advances/prepayments** reduce future instalment dues as allocated; the projected interest on later instalments is not regenerated automatically — use an amendment to re-schedule after a large prepayment.
- **Revolving facilities** are modelled as interest-only with ad-hoc drawdowns (additional disbursements) and repayments.
- **Local development** uses PGlite, which allows only one process per data directory (stop the dev server before seeding).
- **Database row-level security** policies are not enabled; isolation is enforced in the single data-access layer and covered by tests. RLS can be added as defence in depth.
- **Data migration** from existing spreadsheets/books is not included; a migration would import investors, agreements (as approved versions) and opening balances via adjustment entries with maker-checker approval.

## Pending integrations (future modules, per scope)

Bank execution / payment initiation, accounting sync (Tally / Zoho Books), e-signature provider, SMS provider, live bank
feeds, treasury & collateral management, read-only auditor role, optional AI reporting restricted to authorised records.

## Before production

1. Legal/accounting advisers validate contractual terms, lending classification, withholding, document retention and regulatory obligations.
2. Business owner approves calculation rules (docs/CALCULATIONS.md), report definitions and workflows.
3. Configure environments and secrets; run the staging smoke test and a restore test.
4. Load test on staging; review Neon plan limits and Vercel cron frequency for your plan.
