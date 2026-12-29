# Security & access control

## Role capability matrix (enforced server-side)

| Capability | Admin | Coordinator | User (Investor) |
|---|---|---|---|
| View investor records | All authorised entities | Assigned only (effective-dated) | Own memberships only |
| Create / invite investor | Yes | Draft → admin approval | No |
| Assign coordinator | Yes | No | No |
| Create agreements | Yes (→ approval) | Draft only | No |
| Change financial terms | Amendment → approval | No | No |
| Record repayment | Yes (maker) | Submit for approval | No |
| Approve / post ledger | Authorised checker, never own request | No | No |
| View statements | All scoped | Assigned only | Own (if membership allows) |
| Upload documents | Yes (incl. internal) | Assigned only (incl. internal) | Own, limited categories, investor-visible only |
| Messages / tickets | All scoped | Assigned only | Own only; internal notes never returned |
| Audit & settings | Permission based | Own scoped actions | Own activity (login history, sessions) |

Effective permissions = role defaults (`src/server/rbac.ts`) ± per-user overrides (Settings → Users), constrained by
scope: admin entity access (`all_entities` or `user_entity_access`), investor memberships, and coordinator assignments
whose `[effective_from, effective_to)` window contains today and that have not ended. Scope is reloaded from the
database on every request, page, server action, API call, export and download — reassignment, membership revocation and
deactivation take effect immediately. Client-supplied IDs are always re-checked; out-of-scope IDs return 404.

## Identity

- Invite-only onboarding; the invitation link (hashed token, 72 h, single use) doubles as email verification.
- Passwords: scrypt (N=2¹⁵), policy ≥12 chars with mixed classes; reset links 30 min, single use, revoke all sessions.
- MFA: RFC 6238 TOTP; **mandatory for admins** (enrolment forced at first sign-in), optional for others. Secrets encrypted at rest.
- Sessions: random 256-bit tokens stored as SHA-256 hashes; `HttpOnly`, `Secure` (prod), `SameSite=Lax` cookie; 12 h absolute, 60 min idle; user-visible session list with revoke; login history.
- Lockout after 5 failed attempts (15 min); DB-backed rate limits on login, MFA, reset and every API (per user per minute) — works across serverless instances.

## Data protection

- Bank account and identification numbers: AES-256-GCM field encryption (`enc:v1:<key-id>:…`), masked (`•••• 1234`) in UI and APIs; reveal is admin-only, reason-required and audited. Key rotation supported (`FIELD_ENCRYPTION_KEY_PREVIOUS`).
- Bank detail changes require maker-checker approval; the approval payload carries only masked values (plus ciphertext).
- Documents: private bucket; uploads via 10-minute signed PUT URLs; server verifies size, magic bytes vs MIME/extension allow-list (PDF, PNG, JPEG, CSV, XLSX), SHA-256 checksum and malware screening (EICAR/executable/script heuristics + optional ClamAV endpoint); failing files are quarantined. Downloads are 5-minute signed URLs issued only after an access check and logged.
- Audit: append-only (DB triggers), SHA-256 hash chain (`verifyAuditChain`, shown on the Audit page), redaction of secrets; records actor, role, IP, user agent, request ID, before/after, approval reference and reason.
- External notifications (email/WhatsApp/SMS) never contain amounts; only "sign in to view" messages using approved templates.
- Logs avoid secrets; errors returned to clients are generic with a request ID.

## Application security controls

| Threat | Mitigation |
|---|---|
| SQL injection | Drizzle parameterised queries; no string-built SQL with user input |
| XSS | React escaping; no `dangerouslySetInnerHTML`; restrictive CSP (`default-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'`) |
| CSRF | Server actions' origin check; `/api/v1` cookie-authenticated writes require same-origin `Origin`; `SameSite=Lax` cookies |
| SSRF | No user-controlled outbound URLs; provider endpoints fixed by configuration |
| IDOR | Every lookup re-checks scope; 404 on out-of-scope IDs; tests probe cross-investor IDs, files, reports, statements |
| Malicious uploads | Allow-list, sniffing, size limit, scanning, quarantine, `Content-Disposition: attachment`, `nosniff` |
| CSV injection | Exported cells starting with `= + - @` are prefixed |
| Clickjacking / sniffing | `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, HSTS, Referrer/Permissions policies |
| Replay / double posting | Unique posting/accrual/event keys; approvals lock the request row; version checks before apply |
| Cron abuse | `Authorization: Bearer CRON_SECRET`, constant-time comparison |
| Webhooks | No inbound webhooks in this release; when added, verify provider signatures before processing |

## Maker-checker

High-impact actions create immutable approval requests with exact before/after values, reason and proof: investor
onboarding (coordinator drafts), new agreements, amendments/rate changes/renewals/restructures, capital receipts,
repayments, waivers, adjustments (2 approvals by default), reversals, capitalisation, bank-detail changes, settlement,
and backdated entries (extra policy). Thresholds by action, entity and amount are configurable. Posting happens only
when all approvals are complete and the underlying record version still matches; otherwise the apply fails and the
request must be rejected and resubmitted.

## Verified by automated tests

`tests/workflow.test.ts` and `tests/integrity.test.ts`: cross-investor access via API/pages/statements/exports,
reassigned coordinators, entity-restricted admins, revoked/deactivated users, lockout, maker self-approval, concurrent
approvals, duplicate events, duplicate UTRs, immutability triggers, unbalanced journal rejection, audit-chain integrity,
upload sniffing and malware quarantine.
