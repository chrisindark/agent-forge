/**
 * L8 Postgres integration / parity tests.
 *
 * Hermetic default: skipped unless `POSTGRES_TEST_URL` is set (CI runs a
 * Dockerized Postgres service; locally use Docker and `npm run test:postgres`).
 * The same deterministic scenario runs against PostgresTriageStore and
 * SqliteTriageStore and asserts identical results.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { PostgresTriageStore } from "../src/agents/gmail-assistant/storage/postgres-store.js";
import {
  loadPostgresMigrations,
  runPostgresMigrations,
} from "../src/agents/gmail-assistant/storage/postgres-migrations.js";
import { SqliteTriageStore } from "../src/agents/gmail-assistant/storage/sqlite-store.js";
import type { AgentEvent } from "../src/core/tracing/events.js";
import type {
  TriageRecord,
  TriageRunRecord,
  TriageStore,
} from "../src/agents/gmail-assistant/storage/types.js";

const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL;
const describePostgres = POSTGRES_TEST_URL ? describe : describe.skip;

function record(
  tenantId: string,
  messageId: string,
  overrides: Partial<TriageRecord> = {},
): TriageRecord {
  return {
    tenantId,
    messageId,
    threadId: `thread-${messageId}`,
    subject: `Subject ${messageId}`,
    sender: "sender@example.com",
    receivedAt: "2026-11-01T09:00:00.000Z",
    category: "work",
    importance: "high",
    urgency: "urgent",
    actionRequired: true,
    suggestedAction: "keep",
    confidence: 0.95,
    labelsApplied: ["AI/Action Required"],
    labelsRemoved: ["INBOX"],
    retainedInInbox: false,
    status: "applied",
    processedAt: "2026-11-01T10:00:00.000Z",
    ...overrides,
  };
}

function runRecord(
  tenantId: string,
  runId: string,
  overrides: Partial<TriageRunRecord> = {},
): TriageRunRecord {
  return {
    runId,
    tenantId,
    command: "cleanupInbox",
    query: "label:INBOX",
    dryRun: true,
    allowArchiving: false,
    totalScanned: 3,
    totalProcessed: 2,
    totalSkipped: 1,
    status: "completed",
    startedAt: "2026-11-01T09:00:00.000Z",
    finishedAt: "2026-11-01T09:00:05.000Z",
    durationMs: 5000,
    ...overrides,
  };
}

function event(
  tenantId: string,
  eventId: string,
  runId: string,
  seq: number,
  ts: string,
  overrides: Partial<AgentEvent> = {},
): AgentEvent {
  return {
    eventId,
    runId,
    seq,
    ts,
    level: "info",
    source: "gmail",
    type: "run.started",
    agent: "gmail-assistant",
    tenantId,
    data: { seq },
    ...overrides,
  };
}

async function runParityScenario(
  store: TriageStore,
  tenantA: string,
  tenantB: string,
): Promise<Record<string, unknown>> {
  await store.init();
  await store.dropTenant(tenantA);
  await store.dropTenant(tenantB);
  const out: Record<string, unknown> = {};

  // Records / dedupe / overwrite / failed retry semantics
  await store.recordBatch([
    record(tenantA, "m1", {
      category: "finance",
      runId: "run-a",
      status: "dry_run",
      retainedInInbox: true,
    }),
    record(tenantA, "m2", { category: "work", runId: "run-a", status: "applied" }),
    record(tenantA, "m3", {
      category: "newsletters",
      status: "failed",
      error: "transient",
      runId: "run-a",
    }),
    record(tenantB, "m-other", { category: "work", subject: "Cross tenant secret" }),
  ]);
  await store.recordBatch([
    record(tenantA, "m2", {
      category: "work",
      subject: "Updated subject",
      runId: undefined,
      status: "applied",
    }),
  ]);

  out.isProcessed = [
    await store.isProcessed(tenantA, "m1"),
    await store.isProcessed(tenantA, "m3"),
    await store.isProcessed(tenantA, "missing"),
  ];
  out.filterUnprocessed = await store.filterUnprocessed(tenantA, ["m1", "m2", "m3", "missing"]);
  out.getRecordM2 = await store.getRecord(tenantA, "m2");
  out.getRecordMissing = (await store.getRecord(tenantA, "missing")) ?? null;
  out.listAll = await store.listRecords(tenantA);
  out.listWork = await store.listRecords(tenantA, { category: "work" });
  out.listSearch = await store.listRecords(tenantA, { search: "UPDATED" });
  out.listPaged = await store.listRecords(tenantA, { limit: 1, offset: 1 });
  out.listByRun = await store.listRecords(tenantA, { runId: "run-a" });
  out.count = await store.countRecords(tenantA, { category: "work" });
  out.byRun = await store.getRecordsByRun(tenantA, "run-a");
  out.stats = await store.getStats(tenantA);

  // Checkpoints
  await store.saveCheckpoint({
    tenantId: tenantA,
    query: "label:INBOX",
    pageToken: "p0",
    nextPageToken: "p1",
    totalProcessed: 5,
    updatedAt: "2026-11-01T10:00:00.000Z",
  });
  await store.saveCheckpoint({
    tenantId: tenantA,
    query: "label:INBOX",
    pageToken: "p0",
    nextPageToken: "p2",
    totalProcessed: 9,
    lastMessageDate: "2026-10-31T00:00:00.000Z",
    updatedAt: "2026-11-01T11:00:00.000Z",
  });
  out.checkpoint = await store.getCheckpoint(tenantA, "label:INBOX");
  out.missingCheckpoint = (await store.getCheckpoint(tenantA, "other")) ?? null;

  // Runs / status updates / extended columns
  await store.recordRun(runRecord(tenantA, "run-a"));
  await store.recordRun(
    runRecord(tenantA, "run-a", {
      status: "completed",
      totalProcessed: 3,
      parentRunId: "parent-1",
      steps: 4,
      totalTokens: 900,
      estimatedCostUsd: 0.001234,
    }),
  );
  out.runA = await store.getRun(tenantA, "run-a");
  out.listRuns = await store.listRuns(tenantA);
  await store.updateRecordStatus(tenantA, "m1", "rolled_back");
  out.afterStatusUpdate = await store.getRecord(tenantA, "m1");
  await store.applyRecordAction(tenantA, "m1", ["INBOX", "UNREAD"]);
  out.afterApplyAction = await store.getRecord(tenantA, "m1");

  // Events, dedupe, tree listing, tail cursors, pruning
  const e1 = event(tenantA, "ev-1", "run-a", 0, "2026-11-01T09:00:01.000Z");
  const e2 = event(tenantA, "ev-2", "run-a:batch-1", 0, "2026-11-01T09:00:02.000Z", {
    parentRunId: "run-a",
  });
  const e3 = event(tenantA, "ev-3", "run-a", 1, "2026-11-01T09:00:03.000Z", {
    type: "run.finished",
    data: { ok: true },
  });
  const otherEvent = event(tenantB, "ev-other", "run-other", 0, "2026-11-01T09:00:04.000Z");
  await store.appendEvents(tenantA, [e1, e2, e3]);
  await store.appendEvents(tenantA, [e1, e2, e3]);
  await store.appendEvents(tenantB, [otherEvent]);
  out.eventsOwn = await store.listEvents(tenantA, "run-a");
  out.eventsTree = await store.listEvents(tenantA, "run-a", { includeDescendants: true });
  out.eventsOther = await store.listEvents(tenantA, "run-other");
  out.eventsTenantB = await store.listEvents(tenantB, "run-other");
  out.maxRowidPositive = (await store.maxEventRowid(tenantA)) > 0;
  out.maxRowidEmptyTenant = await store.maxEventRowid(`${tenantA}-empty`);

  const firstTail = await store.tailEvents(tenantA, 0, { limit: 1 });
  const secondTail = await store.tailEvents(tenantA, firstTail.nextRowid, { limit: 10 });
  out.tail = {
    first: firstTail.events.map((e) => e.eventId),
    second: secondTail.events.map((e) => e.eventId),
    empty: (await store.tailEvents(tenantA, secondTail.nextRowid)).events.map((e) => e.eventId),
    filter: (await store.tailEvents(tenantA, 0, { runId: "run-a:batch-1" })).events.map(
      (e) => e.eventId,
    ),
  };

  // Old event + old/fresh/running runs for retention + orphan reaping
  await store.appendEvents(tenantA, [
    event(tenantA, "ev-old", "run-old", 0, "2026-10-01T00:00:00.000Z"),
    event(tenantA, "ev-fresh", "run-fresh", 0, "2026-11-20T00:00:00.000Z"),
  ]);
  await store.recordRun(
    runRecord(tenantA, "run-old", {
      status: "running",
      startedAt: "2026-10-01T00:00:00.000Z",
      finishedAt: undefined,
    }),
  );
  await store.recordRun(
    runRecord(tenantA, "run-fresh", {
      status: "running",
      startedAt: "2026-11-20T00:00:00.000Z",
      finishedAt: undefined,
    }),
  );
  out.orphans = (await store.listOrphanRuns(tenantA, "2026-11-10T00:00:00.000Z")).map(
    (r) => r.runId,
  );
  const reaped = await store.reapOrphanRuns(tenantA, "2026-11-10T00:00:00.000Z");
  out.reaped = reaped.map((r) => ({
    runId: r.runId,
    status: r.status,
    errorKind: r.errorKind,
    error: r.error,
    hasFinishedAt: Boolean(r.finishedAt),
  }));
  out.reapedAgain = await store.reapOrphanRuns(tenantA, "2026-11-10T00:00:00.000Z");
  out.remainingRunning = (await store.getRun(tenantA, "run-fresh"))?.status;

  out.prunedEvents = await store.pruneEvents(tenantA, "2026-11-10T00:00:00.000Z");
  out.eventsAfterPrune = await store.listEvents(tenantA, "run-fresh");
  out.prunedRuns = await store.pruneRuns(tenantA, "2026-11-10T00:00:00.000Z");
  out.runOldAfterPrune = (await store.getRun(tenantA, "run-old")) ?? null;
  out.runFreshAfterPrune = (await store.getRun(tenantA, "run-fresh"))?.status;
  out.runCompletedAfterPrune = await store.getRun(tenantA, "run-a");

  // Tenant listing (only our tenants) + purge
  const ours = async () =>
    (await store.listTenantIds()).filter((id) => id === tenantA || id === tenantB);
  out.tenantsBeforeDrop = await ours();
  await store.dropTenant(tenantA);
  out.tenantsAfterDrop = await ours();
  out.afterDrop = {
    records: await store.listRecords(tenantA),
    stats: await store.getStats(tenantA),
    checkpoint: (await store.getCheckpoint(tenantA, "label:INBOX")) ?? null,
    runs: await store.listRuns(tenantA),
    events: await store.listEvents(tenantA, "run-a", { includeDescendants: true }),
  };
  out.tenantBStillExists = (await store.getRecord(tenantB, "m-other"))?.messageId;

  // Invalid tenant id rejection
  let invalidMessage = "";
  try {
    await store.getStats("../escape");
  } catch (err) {
    invalidMessage = err instanceof Error ? err.message : String(err);
  }
  out.invalidTenantError = invalidMessage;

  // Cleanup remaining test tenant
  await store.dropTenant(tenantB);
  await store.close();
  return out;
}

describePostgres("L8 PostgresTriageStore integration", () => {
  const url = POSTGRES_TEST_URL!;
  const suffix = randomUUID().slice(0, 8);
  const tenantA = `pg-parity-a-${suffix}`;
  const tenantB = `pg-parity-b-${suffix}`;

  it("applies canonical SQL migrations idempotently with role/grants", async () => {
    const pool = new Pool({ connectionString: url });
    try {
      const first = await runPostgresMigrations(pool);
      expect(first.applied.length).toBeGreaterThanOrEqual(3);
      const second = await runPostgresMigrations(pool);
      expect(second.applied).toEqual([]);
      const rows = await pool.query<{ id: string }>(
        "SELECT id FROM agent_forge_schema_migrations ORDER BY id",
      );
      const ids = rows.rows.map((r) => r.id);
      for (const migration of loadPostgresMigrations()) {
        expect(ids).toContain(migration.id);
      }
      const tables = await pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
      );
      const names = tables.rows.map((r) => r.table_name);
      expect(names).toEqual(
        expect.arrayContaining([
          "tenants",
          "tenant_members",
          "gmail_accounts",
          "processed_messages",
          "checkpoints",
          "triage_runs",
          "run_events",
          "agent_forge_schema_migrations",
        ]),
      );

      const role = await pool.query<{
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
      }>(
        "SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'agent_forge_app'",
      );
      expect(role.rows[0]).toEqual({
        rolsuper: false,
        rolbypassrls: false,
        rolcreaterole: false,
        rolcreatedb: false,
      });
      const migrationTablePrivilege = await pool.query<{ can_select: boolean }>(
        "SELECT has_table_privilege('agent_forge_app', 'agent_forge_schema_migrations', 'SELECT') AS can_select",
      );
      expect(migrationTablePrivilege.rows[0]?.can_select).toBe(false);
    } finally {
      await pool.end();
    }
  });

  it("enforces RLS with app role context and tenant/account helpers (L9.3 schema)", async () => {
    const pool = new Pool({ connectionString: url });
    const tenantA = randomUUID();
    const userA = randomUUID();
    const accountA = `rls-account-a-${suffix}`;
    const otherAccount = `rls-account-b-${suffix}`;
    try {
      await runPostgresMigrations(pool);
      const store = new PostgresTriageStore({ connectionString: url });
      await store.init();

      await pool.query("DELETE FROM tenants WHERE id = $1", [tenantA]);
      await pool.query(
        "INSERT INTO tenants (id, name, plan, max_gmail_accounts, owner_user_id) VALUES ($1, 'RLS Test', 'personal', 1, $2::uuid)",
        [tenantA, userA],
      );
      await pool.query(
        "INSERT INTO tenant_members (tenant_id, user_id, role) VALUES ($1, $2::uuid, 'owner')",
        [tenantA, userA],
      );
      await pool.query(
        "INSERT INTO gmail_accounts (id, tenant_id, label, email_address) VALUES ($1, $2, 'A', 'a@example.com')",
        [accountA, tenantA],
      );
      await store.recordBatch([record(tenantA, "rls-msg-a")]);
      // Legacy store writes account_id = tenantId until scoped TriageScope (L9.3) lands.
      await pool.query(
        "UPDATE processed_messages SET account_id = $2 WHERE tenant_id = $1 AND message_id = 'rls-msg-a'",
        [tenantA, accountA],
      );

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE agent_forge_app");
        await client.query(
          "SELECT set_config('app.current_user_id', $1, true), set_config('app.current_tenant_id', $2, true), set_config('app.current_account_id', $3, true)",
          [userA, tenantA, accountA],
        );
        const tenants = await client.query<{ id: string }>("SELECT id FROM tenants ORDER BY id");
        expect(tenants.rows.map((r) => r.id)).toEqual([tenantA]);
        const members = await client.query<{ tenant_id: string }>(
          "SELECT tenant_id FROM tenant_members",
        );
        expect(members.rows.map((r) => r.tenant_id)).toEqual([tenantA]);
        const accounts = await client.query<{ id: string }>(
          "SELECT id FROM gmail_accounts ORDER BY id",
        );
        expect(accounts.rows.map((r) => r.id)).toEqual([accountA]);
        const messages = await client.query<{ account_id: string; message_id: string }>(
          "SELECT account_id, message_id FROM processed_messages ORDER BY message_id",
        );
        expect(messages.rows).toEqual([{ account_id: accountA, message_id: "rls-msg-a" }]);

        // Wrong account context sees no triage rows and cannot insert cross-account rows.
        await client.query("SELECT set_config('app.current_account_id', $1, true)", [otherAccount]);
        expect((await client.query("SELECT * FROM processed_messages")).rows).toEqual([]);
        await client.query("SAVEPOINT rls_cross");
        await expect(
          client.query(
            `INSERT INTO processed_messages (
              tenant_id, account_id, message_id, thread_id, category, importance, urgency,
              action_required, confidence, labels_applied, labels_removed, retained_in_inbox,
              status, processed_at
            ) VALUES ($1, $2, 'rls-cross', 't', 'work', 'normal', 'none', false, 0.9,
              '[]'::jsonb, '[]'::jsonb, true, 'dry_run', '2026-11-01T00:00:00Z')`,
            [tenantA, accountA],
          ),
        ).rejects.toThrow(/row-level security|policy/i);
        await client.query("ROLLBACK TO SAVEPOINT rls_cross");

        // Wrong tenant context sees no tenant/account rows.
        await client.query(
          "SELECT set_config('app.current_tenant_id', $1, true), set_config('app.current_account_id', $2, true)",
          [randomUUID(), randomUUID()],
        );
        expect((await client.query("SELECT * FROM gmail_accounts")).rows).toEqual([]);
        expect((await client.query("SELECT * FROM processed_messages")).rows).toEqual([]);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }

      await store.dropTenant(tenantA);
      await pool.query("DELETE FROM gmail_accounts WHERE tenant_id = $1", [tenantA]);
      await pool.query("DELETE FROM tenant_members WHERE tenant_id = $1", [tenantA]);
      await pool.query("DELETE FROM tenants WHERE id = $1", [tenantA]);
    } finally {
      await pool.end();
    }
  });

  it("matches SqliteTriageStore behavior across the full contract", async () => {
    const sqliteStore = new SqliteTriageStore({ dbPath: ":memory:" });
    const postgresStore = new PostgresTriageStore({
      connectionString: url,
      autoMigrate: true,
    });
    const sqliteResult = await runParityScenario(sqliteStore, tenantA, tenantB);
    const postgresResult = await runParityScenario(postgresStore, tenantA, tenantB);
    expect(postgresResult).toEqual(sqliteResult);
  });
});
