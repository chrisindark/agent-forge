/**
 * Postgres schema migrations for TriageStore (L8).
 *
 * Migrations are embedded (no external files) so the built package and tests
 * can apply them without filesystem assumptions. They are idempotent and
 * tracked in `agent_forge_schema_migrations`.
 */
import type { Pool, PoolClient } from "pg";

export interface PostgresMigration {
  id: string;
  sql: string;
}

export const POSTGRES_MIGRATIONS: readonly PostgresMigration[] = [
  {
    id: "0001_triage_store",
    sql: `
      CREATE TABLE IF NOT EXISTS processed_messages (
        tenant_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        subject TEXT,
        sender TEXT,
        received_at TEXT,
        category TEXT NOT NULL,
        importance TEXT NOT NULL,
        urgency TEXT NOT NULL,
        action_required BOOLEAN NOT NULL,
        suggested_action TEXT,
        confidence DOUBLE PRECISION NOT NULL,
        labels_applied JSONB NOT NULL DEFAULT '[]'::jsonb,
        labels_removed JSONB NOT NULL DEFAULT '[]'::jsonb,
        retained_in_inbox BOOLEAN NOT NULL,
        status TEXT NOT NULL,
        processed_at TEXT NOT NULL,
        error TEXT,
        PRIMARY KEY (tenant_id, message_id)
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        tenant_id TEXT NOT NULL,
        query TEXT NOT NULL,
        page_token TEXT,
        next_page_token TEXT,
        total_processed INTEGER NOT NULL DEFAULT 0,
        last_message_date TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, query)
      );

      CREATE TABLE IF NOT EXISTS triage_runs (
        run_id TEXT NOT NULL PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        command TEXT NOT NULL,
        query TEXT,
        dry_run BOOLEAN NOT NULL,
        allow_archiving BOOLEAN NOT NULL,
        total_scanned INTEGER NOT NULL DEFAULT 0,
        total_processed INTEGER NOT NULL DEFAULT 0,
        total_skipped INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        error TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER,
        parent_run_id TEXT,
        steps INTEGER,
        total_tokens INTEGER,
        estimated_cost_usd DOUBLE PRECISION,
        error_kind TEXT
      );

      CREATE TABLE IF NOT EXISTS run_events (
        event_seq BIGSERIAL PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        run_id TEXT NOT NULL,
        parent_run_id TEXT,
        seq INTEGER NOT NULL,
        ts TEXT NOT NULL,
        level TEXT NOT NULL,
        source TEXT NOT NULL,
        type TEXT NOT NULL,
        agent TEXT,
        tenant_id TEXT,
        data_json TEXT NOT NULL,
        CONSTRAINT run_events_run_seq_unique UNIQUE (run_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_processed_messages_tenant_status
        ON processed_messages (tenant_id, status);
      CREATE INDEX IF NOT EXISTS idx_processed_messages_tenant_category
        ON processed_messages (tenant_id, category);
      CREATE INDEX IF NOT EXISTS idx_processed_messages_tenant_processed_at
        ON processed_messages (tenant_id, processed_at);
      CREATE INDEX IF NOT EXISTS idx_processed_messages_tenant_run_id
        ON processed_messages (tenant_id, run_id);
      CREATE INDEX IF NOT EXISTS idx_triage_runs_tenant_started
        ON triage_runs (tenant_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_run_events_tenant_seq
        ON run_events (tenant_id, event_seq);
      CREATE INDEX IF NOT EXISTS idx_run_events_ts
        ON run_events (ts);
      CREATE INDEX IF NOT EXISTS idx_run_events_parent
        ON run_events (parent_run_id);
    `,
  },
];

type Queryable = Pick<Pool, "query"> | Pick<PoolClient, "query">;

export async function runPostgresMigrations(pool: Pool): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('agent_forge_schema_migrations'))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_forge_schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const appliedResult = await client.query<{ id: string }>(
      "SELECT id FROM agent_forge_schema_migrations",
    );
    const applied = new Set(appliedResult.rows.map((row) => row.id));
    const newlyApplied: string[] = [];
    for (const migration of POSTGRES_MIGRATIONS) {
      if (applied.has(migration.id)) continue;
      await client.query(migration.sql);
      await client.query("INSERT INTO agent_forge_schema_migrations (id) VALUES ($1)", [
        migration.id,
      ]);
      newlyApplied.push(migration.id);
    }
    await client.query("COMMIT");
    return newlyApplied;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback failures; surface the original error.
    }
    throw err;
  } finally {
    client.release();
  }
}

/** Applies migrations using an existing client/queryable (for tests/tools). */
export async function withPostgresMigrationLock(
  queryable: Queryable,
  fn: () => Promise<void>,
): Promise<void> {
  await queryable.query("BEGIN");
  try {
    await queryable.query(
      "SELECT pg_advisory_xact_lock(hashtext('agent_forge_schema_migrations'))",
    );
    await fn();
    await queryable.query("COMMIT");
  } catch (err) {
    try {
      await queryable.query("ROLLBACK");
    } catch {
      // Ignore rollback failure.
    }
    throw err;
  }
}
