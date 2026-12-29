# Operations runbook

## Environments

| Environment | Vercel | Database | Storage | Notifications |
|---|---|---|---|---|
| Development | local `npm run dev` | embedded PGlite (`.data/pglite`) | local disk (dev only) | console log |
| Preview / staging | Preview deployments (or a separate `investors-circle-staging` project) | separate Neon project/branch — **never production data** | separate bucket | sandbox Resend key, WhatsApp disabled |
| Production | Production deployment | Neon production (pooled URL, PITR enabled) | private bucket, versioning on | production keys |

Every environment has its own `APP_SECRET`, `FIELD_ENCRYPTION_KEY`, `CRON_SECRET`, database, bucket and provider keys
(see `.env.example`). Production refuses to start crypto with development fallbacks and refuses local disk storage.

## First deployment

1. Create a Neon project (region near `bom1`), enable point-in-time restore; copy the **pooled** connection string.
2. Create a private S3-compatible bucket (block public access, SSE enabled, versioning on, lifecycle per retention policy) and an access key limited to that bucket. Configure CORS to allow `PUT` from your app origin.
3. In Vercel: import the repository, set all variables from `.env.example` per environment, set `STORAGE_DRIVER=s3`.
4. Deploy. `npm run vercel-build` applies migrations then builds. Check `GET /api/health`.
5. Create the first administrator from a trusted machine (there is no public sign-up):
   ```bash
   DATABASE_URL="<production pooled url>" APP_URL="https://<your-domain>" npx tsx scripts/create-admin.ts owner@company.example "Owner Name"
   ```
   Send the printed single-use link through an approved private channel. The owner sets a password and enrols MFA on first sign-in, then invites other admins (a **second admin is required** to act as checker).
6. Add business entities, holidays, benchmark rates and approval thresholds under **Settings**.
7. Verify cron in Vercel → Settings → Cron Jobs. Hobby plans allow only daily crons: change `dispatch` to daily or use a Pro plan.

## Releases and migrations

- CI (`.github/workflows/ci.yml`) runs typecheck, all tests, a migration-drift check and a build on every PR; e2e runs against a seeded build.
- Schema change: edit `src/db/schema.ts` → `npm run db:generate` → review SQL → commit. Migrations must be **additive and backward compatible** (expand → deploy → contract) so the previous deployment keeps working during rollout and rollback.
- Production release gate: staging deployed from the same commit, smoke test (sign-in for each role, record + approve a payment on staging, export a statement), `/admin/ledger?tab=integrity` green.

## Rollback

- Application: Vercel → Deployments → previous production deployment → *Promote to Production* (instant). Safe because migrations are additive.
- Data correction: **never** edit posted rows (the database forbids it). Use reversal or adjustment requests through maker-checker.
- Database disaster: Neon point-in-time restore to a new branch at the timestamp before the incident → verify integrity checks on the branch → switch `DATABASE_URL` → redeploy. Re-run the daily job for any missed business dates (idempotent).

## Backups & restore test (quarterly)

1. Create a Neon branch from production at "now − 1h".
2. Point a staging deployment at it; run `/admin/ledger?tab=integrity` (journal balance + audit hash chain) and export a statement for a sample investor; compare with production.
3. Record the result in the operations log; delete the branch.
Object storage: bucket versioning + lifecycle; restore objects by version ID.

## Scheduled processing

| Endpoint | Schedule (UTC) | Purpose |
|---|---|---|
| `/api/cron/daily` | `30 19 * * *` (00:30 IST) | accruals, compounding, fees, due/overdue classification, default interest, reminders, SLA escalation, document expiry |
| `/api/cron/dispatch` | `*/10 * * * *` | outbox fan-out and email/WhatsApp delivery with retries |

- Authenticated with `Authorization: Bearer $CRON_SECRET` (Vercel sends this automatically when `CRON_SECRET` is set).
- Vercel does not retry failed cron invocations. Runs are tracked in `job_runs`; a `partial` (time budget) or `failed` run is resumed/retried by the next invocation; after 5 attempts it is `dead`.
- **Manual rerun:** Admin → Settings → Jobs & delivery → *Run now* (audited). Choose a business date to catch up; *force* re-runs a succeeded date — safe because every posting key is unique.
- Alerting: monitor `/admin/overview` issue flags (failed jobs / dead events) or query `job_runs where status in ('failed','dead')` from your monitoring tool; wire Vercel log drains / Sentry for error alerts.

## Key rotation

- **FIELD_ENCRYPTION_KEY:** set the new key, move the old one to `FIELD_ENCRYPTION_KEY_PREVIOUS`, deploy (decrypt tries both). Re-encrypt rows (one-off script reading and re-writing `bank_account_enc`, `id_number_enc`, `mfa_secret_enc`), then remove the previous key.
- **APP_SECRET:** rotating invalidates outstanding signed storage links (≤10 min) only; sessions are DB tokens and unaffected.
- **CRON_SECRET / provider keys / DB password:** rotate in the provider, update Vercel env, redeploy.
- **User access:** deactivate users or revoke memberships in the UI — sessions are revoked immediately.

## Capacity notes

- Use the Neon **pooled** endpoint; `DATABASE_POOL_MAX` (default 5) per function instance.
- Exports are generated in-request; very large exports (>20k rows) should be split by date range.
- The daily job processes ~25 agreements per batch with a 50 s budget per invocation; at scale, schedule it more often (it resumes from its cursor) or move to a durable queue.
