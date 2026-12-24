# Supabase Backend Boundary (L9 / ADR 0005)

Implements the Supabase-facing backend boundary per
[ADR 0005](./adr/0005-supabase-tenant-rls-auth.md). L9 scope stops at this
backend boundary; stateless Vercel handlers, Postgres usage/audit/rate-limit
backends, SSE/scheduler hosting, and the separate web client remain Phase 2.

## Database roles, pooler URLs, and migrations

- **Migration/direct connection:** `MIGRATION_DATABASE_URL` (canonical
  `supabase/migrations/*.sql`; direct/session port 5432, never the transaction
  pooler). Fallbacks: `DIRECT_URL`, `DATABASE_URL`.
- **Runtime connection:** `DATABASE_URL` — Supabase transaction pooler URL for
  `agent_forge_app.<project-ref>` (`LOGIN NOBYPASSRLS NOSUPERUSER`, no DDL).
  Pool max defaults to 5 locally (`PG_POOL_MAX`); use 1 per serverless instance
  in Phase 2.
- **Privileged/bootstrap credentials** (`SUPABASE_SECRET_KEY` /
  `SUPABASE_SERVICE_ROLE_KEY`, migration role): trusted server/deploy paths only
  — never in request handlers, clients, or browser bundles.

Canonical SQL (`supabase/migrations/`):

| Migration | Contents |
| --- | --- |
| `0001_triage_store.sql` | `tenants`, `tenant_members`, `gmail_accounts` (tenant-owned, encrypted token columns), `processed_messages` / `checkpoints` / `triage_runs` / `run_events` with both `tenant_id` and `account_id`, indexes. |
| `0002_app_role_and_grants.sql` | `agent_forge_app` role (`NOBYPASSRLS`, `NOSUPERUSER`, no DDL), DML/sequence grants + default privileges, revoke `anon`/`authenticated`/PUBLIC, migration table unreachable by app role. |
| `0003_rls_helpers_and_policies.sql` | `current_tenant_id()`, `current_account_id()`, `current_user_id()`, `is_tenant_member()`, `is_tenant_owner()` (fail closed when context unset); RLS enabled on all tables; `FOR ALL TO agent_forge_app` policies with `USING` + `WITH CHECK`. |

Runner CLI:

```bash
# apply pending migrations (checksum tracking, advisory lock, lock_timeout, --to)
npm run db:migrate
npm run db:status
npm run db:set-role-password   # sets APP_DB_ROLE password from APP_DB_PASSWORD
tsx scripts/db-migrate.ts --to=0002_app_role_and_grants
```

Applied migration checksums are recorded in `agent_forge_schema_migrations`;
editing an applied SQL file fails with checksum drift (add a new migration).
`PostgresTriageStore.autoMigrate` defaults to **off**; run migrations in a
deploy/startup step. Weak/default app-role passwords are rejected by
`db:set-role-password` (env `APP_DB_PASSWORD`).

## RLS model & transaction context

Context is transaction-local (`set_config(..., true)`), compatible with the
Supabase transaction pooler:

```sql
BEGIN;
SELECT set_config('app.current_tenant_id', $tenant, true),
       set_config('app.current_account_id', $account, true),
       set_config('app.current_user_id', $user, true);
-- queries run under agent_forge_app; policies fail closed if context is NULL
COMMIT;
```

- Triage tables require both `tenant_id = current_tenant_id()` and
  `account_id = current_account_id()`.
- `gmail_accounts` / `tenant_members` require tenant context + membership;
  `tenants` allows the owner (`owner_user_id = current_user_id()`) or a member.
- `is_tenant_member` / `is_tenant_owner` are `SECURITY DEFINER` with locked
  `search_path` to avoid recursive policy evaluation.
- Functional RLS is tested in `tests/postgres-store.test.ts` (Docker Postgres)
  by running as `agent_forge_app` with context set, confirming own rows are
  visible, other tenant/account rows are hidden, and cross-account inserts are
  rejected by `WITH CHECK`.
- **Current gap (L9.3):** `PostgresTriageStore` still accepts the legacy
  tenant-only API and writes `account_id = tenant_id`; it does not yet run each
  operation in a scoped transaction or accept `TriageScope { tenantId, accountId }`.
  RLS is enforced in the database/tests, but runtime app-role transactions must
  move to the scoped store before serving production traffic as
  `agent_forge_app`. Keep using the trusted/migration connection in the interim.

## Supabase Auth verification (L9.4)

`src/server/supabase-auth.ts`:

- `createSupabaseTokenVerifier`: `jose` JWT verification against cached remote
  JWKS (`SUPABASE_URL` → `https://<url>/auth/v1/.well-known/jwks.json`, or
  `SUPABASE_JWKS_URL`), algorithms `ES256,RS256` default
  (`SUPABASE_JWT_ALGORITHMS`), issuer `<url>/auth/v1`
  (`SUPABASE_JWT_ISSUER`), audience `authenticated`
  (`SUPABASE_JWT_AUDIENCE`). `sub` is required; invalid/expired tokens return
  `undefined` → 401. Injectable `jwks` makes tests hermetic with a local
  ES256 keypair.
- `createSupabaseStudioAuthenticator`: Bearer-only transport
  (`Authorization: Bearer <access token>`; browser cookie sessions are deferred
  per ADR D5). `user_metadata` is ignored for authorization; platform admins
  come only from `PLATFORM_ADMIN_USER_IDS` / `adminUserIds`.
- `createSupabaseTenantResolver(pool)`: runs in a transaction with
  `app.current_user_id` set, resolves tenants from `tenant_members`, provisions
  a personal tenant (`id = user_id`, plan `personal`, max 1 Gmail account)
  idempotently when no membership exists, and maps DB failures to a 503-class
  `SupabaseAuthUnavailableError`.
- Studio maps: invalid/missing token → **401**, no authorized tenants/invalid
  resolved tenant → **403**, resolver/DB outage → **503** (not 401).
- `scripts/studio.ts` wires Supabase auth when `SUPABASE_AUTH_ENABLED=true`
  (requires `DATABASE_URL`); otherwise local-admin `STUDIO_AUTH_TOKEN` mode
  remains loopback-only. Public/non-loopback Studio fails closed without an
  authenticator.

## Local Docker verification

```bash
docker run --rm -d --name agent-forge-pg-test \
  -e POSTGRES_USER=agent_forge -e POSTGRES_PASSWORD=agent_forge \
  -e POSTGRES_DB=agent_forge_test -p 55432:5432 postgres:16-alpine

POSTGRES_TEST_URL=postgres://agent_forge:agent_forge@localhost:55432/agent_forge_test \
  npm run test:postgres

docker rm -f agent-forge-pg-test
```

This runs migration idempotency/role-grant checks, functional RLS checks, and
the SQLite↔Postgres parity scenario. Default `npm test` skips these (hermetic);
CI runs them in the `postgres-integration` job.

## Remaining L9 items

- **L9.2:** quota enforcement at connect time (tenant row lock + account count
  + DB trigger), personal tenant plan integration.
- **L9.3:** `TriageScope { tenantId, accountId }` across stores/callers/tests,
  transaction-local context per store operation, privileged maintenance pool
  for `listTenantIds`/global retention, parity scenario as `agent_forge_app`.
- **L9.5:** `PostgresGmailAccountStore` (encrypted tokens + `TokenCipher`) and
  persisted single-use OAuth state/connect binding.
- **L9.6:** signed internal trigger (`CRON_SECRET` constant-time compare or
  allowlisted admin JWT).
- **L9.7:** app-owned TOTP (post-core).
- **L9.8:** final docs/capability-evidence/CI updates and ticking slices.
