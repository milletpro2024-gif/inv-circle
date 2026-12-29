# Investors Circle

Invite-only platform for administering funds received under lending agreements — Akshara Enterprises.
Three role workspaces (**Admin**, **Coordinator**, **User (Investor)**) on one design system, backed by a deterministic
interest engine and an immutable double-entry ledger that is the single source of truth for every posted amount.

> **Core rule:** the UI is a presentation layer. Every authoritative amount comes from an approved agreement, a
> deterministic calculation, or a verified ledger entry.

## Quick start (local)

Requires Node.js 20+ (tested on 26). No external services are needed locally: the app embeds a real PostgreSQL
(PGlite) and stores files under `.data/`.

```bash
npm install
npm run setup        # migrate + seed FICTIONAL demo data; prints where credentials were written
npm run dev          # http://localhost:3000
```

Demo credentials are random per seed and written to `.data/demo-credentials.txt` (git-ignored). Admin accounts have
MFA enabled — add the listed TOTP secret to an authenticator app, or print the current code with
`npm run totp -- admin@investorscircle.test`.

| Demo login | Role | Shows |
|---|---|---|
| `admin@…` | Admin (maker) | Command centre, onboarding, agreements, approvals queue |
| `checker@…`, `ops@…` | Admin (checkers) | Approve what the maker submitted (makers can never approve their own requests) |
| `rohan@…`, `priya@…` | Coordinator | Assigned portfolio only, tasks, queries, drafts |
| `kabir@…` | Coordinator | Explicit empty state (no assignments) |
| `meera@…`, `northwind@…`, `lotus@…`, `sanjay@…` | Investor | Private portal, statements, documents, simulator |

Reset local data: stop the dev server, then `npm run db:reset && npm run setup`.
(Only one process may open the local PGlite directory at a time.)

## Scripts

| Script | Purpose |
|---|---|
| `npm run dev` / `build` / `start` | Next.js (App Router, Turbopack) |
| `npm test` | 90 Vitest unit, property and integration tests (in-memory PostgreSQL) |
| `npm run test:e2e` | Playwright role workflows (desktop + mobile) — needs `npx playwright install chromium` |
| `npm run typecheck` | TypeScript strict |
| `npm run db:generate` | Generate a migration after editing `src/db/schema.ts` |
| `npm run db:migrate` | Apply migrations to `DATABASE_URL` (or local PGlite) |
| `npm run db:seed` / `db:reset` / `setup` | Demo data management (refuses to run against production) |
| `npm run vercel-build` | Migrate, then build (used by Vercel) |

## Delivery phases (all implemented)

| Phase | Scope | Where |
|---|---|---|
| 1 | Identity, RBAC, investor onboarding, coordinator assignment | `src/server/auth.ts`, `rbac.ts`, `investors.ts` |
| 2 | Agreements, interest engine, projections and schedules | `src/domain/interest/*`, `src/server/agreements.ts` |
| 3 | Ledger, repayment allocation, maker-checker, reconciliation | `ledger.ts`, `payments.ts`, `approvals.ts`, `accruals.ts`, `reconciliation.ts` |
| 4 | Three portals, design system, dashboards, drill-down | `src/app/{admin,coordinator,portal}`, `src/views`, `src/components` |
| 5 | Document vault, communication, notifications, statements, analytics | `documents.ts`, `communication.ts`, `notifications.ts`, `statements.ts`, `reports.ts` |
| 6 | Security, automated tests, deployment config, handover | `tests/`, `e2e/`, `vercel.json`, `.github/workflows`, `docs/` |

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — modules, data model, request flow, diagrams
- [docs/CALCULATIONS.md](docs/CALCULATIONS.md) — interest engine specification, conventions, fixtures
- [docs/OPERATIONS.md](docs/OPERATIONS.md) — environments, deployment, cron, backups, rollback & recovery runbook
- [docs/SECURITY.md](docs/SECURITY.md) — RBAC matrix, controls, threat mitigations
- [docs/HANDOVER.md](docs/HANDOVER.md) — acceptance-gate checklist, limitations, pending integrations, measured performance
- API: `GET /api/v1/openapi` (OpenAPI 3.1)

> Before production: the company's legal and accounting advisers must validate contractual terms, lending
> classification, withholding, document retention and regulatory obligations, and the business owner must approve the
> calculation rules and report definitions (see HANDOVER.md).
