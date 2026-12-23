# Postgres TriageStore (L8)

`PostgresTriageStore` (`src/agents/gmail-assistant/storage/postgres-store.ts`)
implements the same async `TriageStore` contract as `SqliteTriageStore` and
`MemoryTriageStore`, backed by Postgres (`pg` driver).

## Schema & migrations

- Embedded, versioned migrations live in
  `src/agents/gmail-assistant/storage/postgres-migrations.ts`
  (`0001_triage_store`): `processed_messages`, `checkpoints`, `triage_runs`,
  `run_events` (with `event_seq BIGSERIAL` for SSE tailing), indexes, and an
  `agent_forge_schema_migrations` tracking table.
- `PostgresTriageStore.init()` applies pending migrations automatically
  (`autoMigrate: true` default), protected by a Postgres advisory transaction
  lock so concurrent instances do not race.
- Each query enforces `tenant_id = $n` and validates tenant IDs with the shared
  `isValidTenantId` pattern. Postgres RLS policies + Supabase Auth wiring remain
  Phase 2 (L9 / Supabase platform); do not expose this store via PostgREST
  directly without RLS.

## Configuration

```ts
const store = new PostgresTriageStore({
  connectionString: process.env.DATABASE_URL, // or inject a pg Pool
  // autoMigrate: true, max: 5, idleTimeoutMillis: 10_000
});
await store.init();
// Studio: new StudioServer({ store, ... }) or pass store to CLI/agent code
```

`StudioServerOptions.store` accepts any `TriageStore` implementation.

## Dockerized integration / parity test

Hermetic `npm test` skips the Postgres suite (no live network). Run it against a
Dockerized Postgres 16 locally:

```bash
docker run --rm -d --name agent-forge-pg-test \
  -e POSTGRES_USER=agent_forge \
  -e POSTGRES_PASSWORD=agent_forge \
  -e POSTGRES_DB=agent_forge_test \
  -p 55432:5432 postgres:16-alpine

POSTGRES_TEST_URL=postgres://agent_forge:agent_forge@localhost:55432/agent_forge_test \
  npm run test:postgres

docker rm -f agent-forge-pg-test
```

CI (`.github/workflows/ci.yml` → `postgres-integration`) runs the same suite
against a `postgres:16-alpine` service container. The suite verifies migrations
are idempotent and runs one deterministic scenario against both
`PostgresTriageStore` and `SqliteTriageStore`, asserting identical results for
records/dedupe/filters/pagination, checkpoints, runs/status updates, event
append/dedupe/tree listing/tail cursors/pruning, orphan list/reap, retention
prunes, tenant listing, invalid-tenant rejection, and tenant purge.

## Notes / boundaries

- Connection strings and credentials must stay server-side (secret manager);
  never ship them to clients. TLS/SSL options are passed through the `pg`
  connection string/pool configuration.
- Migrations are forward-only embedded SQL; rollback/RLS/role separation and
  Supabase service-role boundaries are Phase 2.
- The SQLite schema migration test remains SQLite-specific; this suite proves
  behavioral parity for the shared async contract.
