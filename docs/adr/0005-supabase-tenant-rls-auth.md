# ADR 0005 — Supabase tenancy, RLS, and Auth boundary

- **Status:** accepted
- **Date:** 2026-12-23
- **Scope:** L9 (Supabase-ready auth boundary) and the Supabase-facing parts of Phase 2
- **Reference implementation:** `nexestate` (`apps/api/src/database/database.service.ts`, `apps/api/migrations/002-003`, `apps/api/src/auth/supabase-auth*.ts`, `apps/api/src/jobs/internal-job.guard.ts`)

## Context

L8 added `PostgresTriageStore` with an async `TriageStore` contract and an
embedded single migration (`0001_triage_store`), but runtime queries rely only
on `tenant_id = $n` filters: there is no application DB role, no grants, no
RLS, and no transaction-local tenant context. Gmail accounts live in an
encrypted local JSON file keyed by account slug, and Studio trusts the
`StudioPrincipal` returned by `StudioAuthenticator` (identity wiring is still
local-admin only).

Phase 2 moves the backend to Supabase Postgres + Supabase Auth. The product
target includes single users, tiered billing, and eventually enterprise
tenants with hundreds of mailboxes, so the tenancy model has to be chosen
before any Supabase schema ships.

## Decisions

### D1 — Tenant is the workspace, billing, and authorization boundary

- A **tenant** owns many **Gmail accounts** (`1:N`); one Gmail account is
  never its own tenant. Billing, plan limits, and membership live on the
  tenant, mirroring nexestate's organization → businesses model.
- Tables: `tenants` (`id`, `name`, `plan`, `max_gmail_accounts`,
  `owner_user_id`, timestamps), `tenant_members` (`tenant_id`, `user_id`,
  `role` in `owner|admin|member`), `gmail_accounts` (`id`, `tenant_id`,
  email/label, encrypted tokens, unique `(tenant_id, lower(email_address))`).
- Triage data carries both `tenant_id` and `account_id` so dedupe,
  checkpoints, runs, and events stay isolated per mailbox while tenant-scoped
  queries (RLS, usage, billing) stay a single predicate:
  `processed_messages (account_id, message_id)`, `checkpoints (account_id,
  query)`, `triage_runs` (`run_id` PK + `tenant_id`, `account_id`),
  `run_events` (`tenant_id`, `account_id` required for triage events).
- Tier quota: `tenants.plan` + `tenants.max_gmail_accounts` (plan defaults in
  code, per-tenant override for enterprise). Enforced server-side in the
  connect flow inside a transaction (`SELECT … FROM tenants WHERE id = $1 FOR
  UPDATE`, then count accounts) before OAuth state is minted; a DB trigger
  enforces the same limit as defense-in-depth. Billing-provider integration is
  out of scope.

### D2 — RLS, roles, and transaction-local context

- Runtime connects as non-superuser `agent_forge_app` (`LOGIN`,
  `NOBYPASSRLS`, `NOSUPERUSER`, no DDL rights); grants are DML + sequence
  usage only, with `ALTER DEFAULT PRIVILEGES` for future tables. Explicitly
  revoke `anon`, `authenticated`, and `PUBLIC`; the migration tracking table
  is unreachable by the app role. Never serve runtime traffic as `postgres`.
- Every store operation runs in a transaction that sets context with
  `set_config('app.current_tenant_id', $1, true)`, plus
  `app.current_account_id` / `app.current_user_id` where relevant.
  Transaction-local (`true`) settings work with Supabase's transaction pooler
  and clear on `COMMIT`; session-level `SET` is forbidden.
- Helper functions `public.current_tenant_id()`, `current_account_id()`, and
  `current_user_id()` return `NULL` when unset so policies fail closed.
  Policies are `FOR ALL TO agent_forge_app USING … WITH CHECK …`; triage
  tables check `tenant_id = current_tenant_id() AND account_id =
  current_account_id()`, `tenant_members` / `gmail_accounts` check tenant
  context plus membership, and per-user tables check `user_id =
  current_user_id()`.
- `TriageStore` methods take an explicit `TriageScope { tenantId, accountId }`
  instead of a bare `tenantId`. SQLite keeps its per-account file path (legacy
  `data/<slug>/triage.db` keeps working); Memory keys on
  `${tenantId}:${accountId}`; Postgres sets both context values per
  transaction.
- Cross-tenant maintenance (`listTenantIds`, global retention) cannot run
  under tenant RLS. `PostgresTriageStore` accepts a separate **privileged
  pool** used only by trusted server/maintenance paths; `dropTenant` stays
  tenant-scoped. Privileged credentials never reach request handlers or
  clients.

### D3 — Migrations and credentials

- Versioned SQL files under `supabase/migrations/` are the single source of
  truth (no duplicated embedded schema). A repo runner provides
  `npm run db:migrate`, `db:status`, and `db:set-role-password` with checksum
  tracking in `agent_forge_schema_migrations`, an advisory lock,
  `lock_timeout`, and a `--to` release stop.
- Migrations use a direct/session connection (`MIGRATION_DATABASE_URL`, port
  5432) and never the transaction pooler (port 6543). Runtime `DATABASE_URL`
  uses the transaction pooler with the `agent_forge_app.<project-ref>` user
  and `sslmode=require`; pool max is 1 on serverless.
- `PostgresTriageStore.autoMigrate` is off by default for app-role runtime;
  migrations run before deploy/startup.
- `SUPABASE_SECRET_KEY` (Admin API) and privileged DB connections are trusted
  server-side only, handled through an admin-header helper that distinguishes
  opaque `sb_secret_...` keys from legacy service-role JWTs. No PostgREST
  exposure for these tables.

### D4 — Supabase Auth verification and identity resolution

- Verify Supabase access tokens server-side with `jose`: cached remote JWKS
  (`createRemoteJWKSet`), algorithms `ES256,RS256`, audience
  `authenticated`, issuer derived from the JWKS/Supabase URL
  (`<url>/auth/v1`), `sub` required. Algorithm, issuer, and audience are
  configurable but default safely.
- `user_metadata` is user-editable and never used for authorization.
  `app_metadata` is admin-controlled and may inform display/admin only;
  authorized tenants are resolved from `tenant_members` in a user-context
  transaction (`app.current_user_id = sub`). A new user's personal tenant
  (`id = user_id`, valid under `isValidTenantId`) is provisioned idempotently.
- Platform admins come from an env allowlist of Supabase user IDs
  (`PLATFORM_ADMIN_USER_IDS`), never from client-supplied headers or
  unverified email claims.
- The verifier accepts an injected JWKS/key resolver so tests are hermetic
  (local keypair, zero live network).

### D5 — Auth transport for Studio

- L9 uses server-side Bearer verification (`Authorization: Bearer <supabase
  access token>`) wired through `StudioAuthenticator`; the authenticator
  returns `{ userId, tenantIds, isAdmin }` with per-route tenant checks
  unchanged. Invalid/expired tokens → `401`, missing membership → `403`,
  database outage → `503` (not `401`).
- A Supabase browser login screen and cookie session for the embedded
  dashboard/SSE are deferred; `STUDIO_AUTH_TOKEN` remains local-admin only,
  and public Studio fails closed without a configured authenticator.

### D6 — L9 scope stops at the Supabase backend boundary

L9 covers: migrations + role/grants, tenants/members/quota, RLS + scoped
stores, Gmail account binding + OAuth state persistence, Supabase JWT
verifier/authenticator, and the signed internal trigger endpoint (ROADMAP
L9.1–L9.6), followed by TOTP (L9.7).

Deferred Phase 2 items: Postgres-backed usage ledger, rate limiter, audit
log, and run records; stateless Vercel handlers; SSE/scheduler hosting; HF
Inference Endpoint config; Gmail OAuth prod config; separate web client.

### D7 — TOTP and other nexestate features

- App-owned TOTP follows nexestate's `user_two_factors` + `TwoFactorService`
  pattern and ships as L9.7 after core L9: `otplib`, AES-256-GCM encrypted
  secret keyed from `TWO_FACTOR_SECRET` (production fail-closed if unset or
  default), scrypt-hashed recovery codes, lockout (5 attempts / 15 min),
  `last_totp_step` replay prevention, and a signed short-lived post-2FA grant
  (`TWO_FACTOR_ISSUER`, `TWO_FACTOR_GRANT_TTL_SECONDS`). Supabase native MFA
  (`aal1`/`aal2` claims) is not used.
- Other nexestate Supabase features (Storage, signup approval/invites,
  impersonation, app-tracked device sessions, Next.js SSR auth) are deferred
  until each is needed.

## Consequences

- **Positive:** billing/enterprise grouping needs no schema change; RLS is
  enforced in depth for both tenant and mailbox; runtime credentials cannot
  alter schema or bypass policies; Supabase Auth plugs into the existing
  `StudioAuthenticator` seam; local SQLite paths remain compatible.
- **Negative / costs:** `TriageStore` call sites and tests must adopt
  `TriageScope`; cross-tenant maintenance requires a privileged pool;
  per-operation transactions add minor overhead; migration runner scripts
  duplicate some plumbing until the app-role migration mode is wired into
  deployment.
- **Migration note:** no Supabase project exists yet, so initial SQL includes
  the `tenant_id`/`account_id` dimensions directly rather than shipping a
  mailbox-tenant schema and immediately rewriting it. Any pre-existing L8
  Postgres database (Docker tests only) is ephemeral; the L8 parity test is
  updated to scoped calls. Existing local SQLite data stays under
  `data/<accountId>/triage.db` and is treated as tenant `local` in
  local-admin mode.

## Follow-up

The pickable implementation checklist lives in
[`ROADMAP.md`](../ROADMAP.md) under L9.1–L9.8.
