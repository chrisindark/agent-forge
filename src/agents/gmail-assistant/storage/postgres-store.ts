/**
 * Postgres-backed TriageStore (L8) implementing the same async contract as
 * SqliteTriageStore/MemoryTriageStore.
 *
 * Works against Dockerized Postgres in integration tests and Supabase Postgres
 * in Phase 2 (connection string from server-only secrets). Tenant isolation is
 * enforced in every query via `tenant_id = $n`; Supabase RLS policies are added
 * in Phase 2 on top of this schema.
 */
import { Pool } from "pg";
import type { AgentEvent } from "../../../core/tracing/events.js";
import { runPostgresMigrations } from "./postgres-migrations.js";
import { isValidTenantId } from "./tenant.js";
import type {
  CheckpointRecord,
  ListEventsOptions,
  ListRecordsOptions,
  TailEventsOptions,
  TailEventsResult,
  TriageRecord,
  TriageRecordStatus,
  TriageRunRecord,
  TriageStats,
  TriageStore,
} from "./types.js";

export interface PostgresTriageStoreOptions {
  /** Postgres connection string (defaults to `DATABASE_URL`). */
  connectionString?: string;
  /** Inject an existing `pg` Pool (caller owns its lifecycle). */
  pool?: Pool;
  /** Run embedded schema migrations on `init()` (default: true). */
  autoMigrate?: boolean;
  /** Max connections for an internally created pool (default: 5). */
  max?: number;
  /** Idle timeout for an internally created pool (default: 10s). */
  idleTimeoutMillis?: number;
  /** Canonical SQL migrations directory when autoMigrate is enabled. */
  migrationsDir?: string;
}

function validateTenant(tenantId: string): void {
  if (!isValidTenantId(tenantId)) {
    throw new Error(`Invalid tenant identifier: "${tenantId}"`);
  }
}

function toBool(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "t";
}

function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseEventData(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  try {
    const parsed = JSON.parse(String(value)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapRecordRow(row: Record<string, unknown>): TriageRecord {
  return {
    tenantId: String(row.tenant_id),
    messageId: String(row.message_id),
    threadId: String(row.thread_id),
    runId: row.run_id ? String(row.run_id) : undefined,
    subject: row.subject ? String(row.subject) : undefined,
    sender: row.sender ? String(row.sender) : undefined,
    receivedAt: row.received_at ? String(row.received_at) : undefined,
    category: String(row.category),
    importance: String(row.importance),
    urgency: String(row.urgency),
    actionRequired: toBool(row.action_required),
    suggestedAction: row.suggested_action ? String(row.suggested_action) : undefined,
    confidence: Number(row.confidence),
    labelsApplied: parseStringArray(row.labels_applied),
    labelsRemoved: parseStringArray(row.labels_removed),
    retainedInInbox: toBool(row.retained_in_inbox),
    status: String(row.status) as TriageRecordStatus,
    processedAt: String(row.processed_at),
    error: row.error ? String(row.error) : undefined,
  };
}

function mapRunRow(row: Record<string, unknown>): TriageRunRecord {
  return {
    runId: String(row.run_id),
    tenantId: String(row.tenant_id),
    command: String(row.command),
    query: row.query ? String(row.query) : undefined,
    dryRun: toBool(row.dry_run),
    allowArchiving: toBool(row.allow_archiving),
    totalScanned: Number(row.total_scanned),
    totalProcessed: Number(row.total_processed),
    totalSkipped: Number(row.total_skipped),
    status: String(row.status) as TriageRunRecord["status"],
    error: row.error ? String(row.error) : undefined,
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : undefined,
    durationMs:
      row.duration_ms !== null && row.duration_ms !== undefined
        ? Number(row.duration_ms)
        : undefined,
    parentRunId: row.parent_run_id ? String(row.parent_run_id) : undefined,
    steps: row.steps !== null && row.steps !== undefined ? Number(row.steps) : undefined,
    totalTokens:
      row.total_tokens !== null && row.total_tokens !== undefined
        ? Number(row.total_tokens)
        : undefined,
    estimatedCostUsd:
      row.estimated_cost_usd !== null && row.estimated_cost_usd !== undefined
        ? Number(row.estimated_cost_usd)
        : undefined,
    errorKind: row.error_kind ? String(row.error_kind) : undefined,
  };
}

function mapEventRow(row: Record<string, unknown>): AgentEvent {
  return {
    eventId: String(row.event_id),
    runId: String(row.run_id),
    parentRunId: row.parent_run_id ? String(row.parent_run_id) : undefined,
    seq: Number(row.seq),
    ts: String(row.ts),
    level: String(row.level) as AgentEvent["level"],
    source: String(row.source) as AgentEvent["source"],
    type: String(row.type),
    agent: row.agent ? String(row.agent) : undefined,
    tenantId: row.tenant_id ? String(row.tenant_id) : undefined,
    data: parseEventData(row.data_json),
  };
}

export class PostgresTriageStore implements TriageStore {
  private readonly pool: Pool;
  private readonly ownsPool: boolean;
  private readonly autoMigrate: boolean;
  private readonly migrationsDir?: string;
  private closed = false;

  constructor(opts: PostgresTriageStoreOptions = {}) {
    if (opts.pool) {
      this.pool = opts.pool;
      this.ownsPool = false;
    } else {
      const connectionString = opts.connectionString ?? process.env.DATABASE_URL;
      if (!connectionString) {
        throw new Error(
          "PostgresTriageStore requires a connectionString (or DATABASE_URL) or an injected pool.",
        );
      }
      this.pool = new Pool({
        connectionString,
        max: opts.max ?? 5,
        idleTimeoutMillis: opts.idleTimeoutMillis ?? 10_000,
      });
      this.ownsPool = true;
    }
    // ADR 0005: migrations run from a deployment/script step by default.
    this.autoMigrate = opts.autoMigrate ?? false;
    this.migrationsDir = opts.migrationsDir;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("Triage store is closed; refusing to use a closed pool.");
    }
  }

  async init(): Promise<void> {
    this.assertOpen();
    if (this.autoMigrate) {
      await runPostgresMigrations(this.pool, { migrationsDir: this.migrationsDir });
    }
    await this.pool.query("SELECT 1");
  }

  async isProcessed(tenantId: string, messageId: string): Promise<boolean> {
    this.assertOpen();
    validateTenant(tenantId);
    const res = await this.pool.query(
      "SELECT 1 FROM processed_messages WHERE tenant_id = $1 AND account_id = $1 AND message_id = $2 AND status <> 'failed' LIMIT 1",
      [tenantId, messageId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async filterUnprocessed(tenantId: string, messageIds: string[]): Promise<string[]> {
    this.assertOpen();
    validateTenant(tenantId);
    if (messageIds.length === 0) return [];
    const res = await this.pool.query(
      "SELECT message_id FROM processed_messages WHERE tenant_id = $1 AND account_id = $1 AND message_id = ANY($2::text[]) AND status <> 'failed'",
      [tenantId, messageIds],
    );
    const processed = new Set(
      res.rows.map((row: { message_id: string }) => String(row.message_id)),
    );
    return messageIds.filter((id) => !processed.has(id));
  }

  async recordBatch(records: TriageRecord[]): Promise<void> {
    this.assertOpen();
    if (records.length === 0) return;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const r of records) {
        validateTenant(r.tenantId);
        await client.query(
          `INSERT INTO processed_messages (
            tenant_id, account_id, message_id, thread_id, run_id, subject, sender, received_at,
            category, importance, urgency, action_required, suggested_action,
            confidence, labels_applied, labels_removed, retained_in_inbox, status, processed_at, error
          ) VALUES ($1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16,$17,$18,$19)
          ON CONFLICT (account_id, message_id) DO UPDATE SET
            tenant_id = EXCLUDED.tenant_id,
            thread_id = EXCLUDED.thread_id,
            run_id = COALESCE(EXCLUDED.run_id, processed_messages.run_id),
            subject = EXCLUDED.subject,
            sender = EXCLUDED.sender,
            received_at = EXCLUDED.received_at,
            category = EXCLUDED.category,
            importance = EXCLUDED.importance,
            urgency = EXCLUDED.urgency,
            action_required = EXCLUDED.action_required,
            suggested_action = EXCLUDED.suggested_action,
            confidence = EXCLUDED.confidence,
            labels_applied = EXCLUDED.labels_applied,
            labels_removed = EXCLUDED.labels_removed,
            retained_in_inbox = EXCLUDED.retained_in_inbox,
            status = EXCLUDED.status,
            processed_at = EXCLUDED.processed_at,
            error = EXCLUDED.error`,
          [
            r.tenantId,
            r.messageId,
            r.threadId,
            r.runId ?? null,
            r.subject ?? null,
            r.sender ?? null,
            r.receivedAt ?? null,
            r.category,
            r.importance,
            r.urgency,
            r.actionRequired,
            r.suggestedAction ?? null,
            r.confidence,
            JSON.stringify(r.labelsApplied ?? []),
            JSON.stringify(r.labelsRemoved ?? []),
            r.retainedInInbox,
            r.status,
            r.processedAt,
            r.error ?? null,
          ],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async getRecord(tenantId: string, messageId: string): Promise<TriageRecord | undefined> {
    this.assertOpen();
    validateTenant(tenantId);
    const res = await this.pool.query(
      "SELECT * FROM processed_messages WHERE tenant_id = $1 AND account_id = $1 AND message_id = $2 LIMIT 1",
      [tenantId, messageId],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? mapRecordRow(row) : undefined;
  }

  private buildListWhere(
    tenantId: string,
    options?: ListRecordsOptions,
  ): { where: string; params: unknown[] } {
    let where = "tenant_id = $1 AND account_id = $1";
    const params: unknown[] = [tenantId];
    const add = (column: string, value: unknown): void => {
      params.push(value);
      where += ` AND ${column} = $${params.length}`;
    };
    if (options?.runId) add("run_id", options.runId);
    if (options?.category) add("category", options.category);
    if (options?.status) add("status", options.status);
    if (options?.search) {
      params.push(`%${options.search}%`);
      const idx = params.length;
      where += ` AND (subject ILIKE $${idx} OR sender ILIKE $${idx})`;
    }
    return { where, params };
  }

  async listRecords(tenantId: string, options?: ListRecordsOptions): Promise<TriageRecord[]> {
    this.assertOpen();
    validateTenant(tenantId);
    const { where, params } = this.buildListWhere(tenantId, options);
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    params.push(limit, offset);
    const res = await this.pool.query(
      `SELECT * FROM processed_messages WHERE ${where} ORDER BY processed_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return (res.rows as Array<Record<string, unknown>>).map(mapRecordRow);
  }

  async countRecords(tenantId: string, options?: ListRecordsOptions): Promise<number> {
    this.assertOpen();
    validateTenant(tenantId);
    const { where, params } = this.buildListWhere(tenantId, options);
    const res = await this.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM processed_messages WHERE ${where}`,
      params,
    );
    return Number((res.rows[0] as { cnt: number } | undefined)?.cnt ?? 0);
  }

  async getRecordsByRun(tenantId: string, runId: string): Promise<TriageRecord[]> {
    this.assertOpen();
    validateTenant(tenantId);
    const res = await this.pool.query(
      "SELECT * FROM processed_messages WHERE tenant_id = $1 AND account_id = $1 AND run_id = $2 ORDER BY processed_at ASC",
      [tenantId, runId],
    );
    return (res.rows as Array<Record<string, unknown>>).map(mapRecordRow);
  }

  async getStats(tenantId: string): Promise<TriageStats> {
    this.assertOpen();
    validateTenant(tenantId);
    const res = await this.pool.query(
      "SELECT category, status, action_required, importance, urgency, retained_in_inbox FROM processed_messages WHERE tenant_id = $1 AND account_id = $1",
      [tenantId],
    );
    const rows = res.rows as Array<Record<string, unknown>>;
    const stats: TriageStats = {
      tenantId,
      totalRecorded: rows.length,
      byCategory: {},
      byStatus: {},
      actionRequiredCount: 0,
      importantCount: 0,
      urgentCount: 0,
      retainedCount: 0,
      archivedCount: 0,
    };
    for (const r of rows) {
      const cat = String(r.category);
      const st = String(r.status);
      stats.byCategory[cat] = (stats.byCategory[cat] ?? 0) + 1;
      stats.byStatus[st] = (stats.byStatus[st] ?? 0) + 1;
      if (toBool(r.action_required)) stats.actionRequiredCount++;
      if (r.importance === "high") stats.importantCount++;
      if (r.urgency === "urgent") stats.urgentCount++;
      if (toBool(r.retained_in_inbox)) {
        stats.retainedCount!++;
      } else {
        stats.archivedCount!++;
      }
    }
    return stats;
  }

  async saveCheckpoint(checkpoint: CheckpointRecord): Promise<void> {
    this.assertOpen();
    validateTenant(checkpoint.tenantId);
    await this.pool.query(
      `INSERT INTO checkpoints (
        tenant_id, account_id, query, page_token, next_page_token, total_processed, last_message_date, updated_at
      ) VALUES ($1,$1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (account_id, query) DO UPDATE SET
        tenant_id = EXCLUDED.tenant_id,
        page_token = EXCLUDED.page_token,
        next_page_token = EXCLUDED.next_page_token,
        total_processed = EXCLUDED.total_processed,
        last_message_date = EXCLUDED.last_message_date,
        updated_at = EXCLUDED.updated_at`,
      [
        checkpoint.tenantId,
        checkpoint.query,
        checkpoint.pageToken ?? null,
        checkpoint.nextPageToken ?? null,
        checkpoint.totalProcessed,
        checkpoint.lastMessageDate ?? null,
        checkpoint.updatedAt,
      ],
    );
  }

  async getCheckpoint(tenantId: string, query: string): Promise<CheckpointRecord | undefined> {
    this.assertOpen();
    validateTenant(tenantId);
    const res = await this.pool.query(
      "SELECT * FROM checkpoints WHERE tenant_id = $1 AND account_id = $1 AND query = $2 LIMIT 1",
      [tenantId, query],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      tenantId: String(row.tenant_id),
      query: String(row.query),
      pageToken: row.page_token ? String(row.page_token) : undefined,
      nextPageToken: row.next_page_token ? String(row.next_page_token) : undefined,
      totalProcessed: Number(row.total_processed),
      lastMessageDate: row.last_message_date ? String(row.last_message_date) : undefined,
      updatedAt: String(row.updated_at),
    };
  }

  async recordRun(run: TriageRunRecord): Promise<void> {
    this.assertOpen();
    validateTenant(run.tenantId);
    await this.pool.query(
      `INSERT INTO triage_runs (
        run_id, tenant_id, account_id, command, query, dry_run, allow_archiving,
        total_scanned, total_processed, total_skipped, status, error,
        started_at, finished_at, duration_ms, parent_run_id, steps,
        total_tokens, estimated_cost_usd, error_kind
      ) VALUES ($1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
      ON CONFLICT (run_id) DO UPDATE SET
        total_scanned = EXCLUDED.total_scanned,
        total_processed = EXCLUDED.total_processed,
        total_skipped = EXCLUDED.total_skipped,
        status = EXCLUDED.status,
        error = EXCLUDED.error,
        finished_at = EXCLUDED.finished_at,
        duration_ms = EXCLUDED.duration_ms,
        parent_run_id = COALESCE(EXCLUDED.parent_run_id, triage_runs.parent_run_id),
        steps = COALESCE(EXCLUDED.steps, triage_runs.steps),
        total_tokens = COALESCE(EXCLUDED.total_tokens, triage_runs.total_tokens),
        estimated_cost_usd = COALESCE(EXCLUDED.estimated_cost_usd, triage_runs.estimated_cost_usd),
        error_kind = COALESCE(EXCLUDED.error_kind, triage_runs.error_kind)`,
      [
        run.runId,
        run.tenantId,
        run.command,
        run.query ?? null,
        run.dryRun,
        run.allowArchiving,
        run.totalScanned,
        run.totalProcessed,
        run.totalSkipped,
        run.status,
        run.error ?? null,
        run.startedAt,
        run.finishedAt ?? null,
        run.durationMs ?? null,
        run.parentRunId ?? null,
        run.steps ?? null,
        run.totalTokens ?? null,
        run.estimatedCostUsd ?? null,
        run.errorKind ?? null,
      ],
    );
  }

  async getRun(tenantId: string, runId: string): Promise<TriageRunRecord | undefined> {
    this.assertOpen();
    validateTenant(tenantId);
    const res = await this.pool.query(
      "SELECT * FROM triage_runs WHERE tenant_id = $1 AND account_id = $1 AND run_id = $2 LIMIT 1",
      [tenantId, runId],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? mapRunRow(row) : undefined;
  }

  async listRuns(tenantId: string, limit = 50): Promise<TriageRunRecord[]> {
    this.assertOpen();
    validateTenant(tenantId);
    const res = await this.pool.query(
      "SELECT * FROM triage_runs WHERE tenant_id = $1 AND account_id = $1 ORDER BY started_at DESC LIMIT $2",
      [tenantId, limit],
    );
    return (res.rows as Array<Record<string, unknown>>).map(mapRunRow);
  }

  async updateRecordStatus(
    tenantId: string,
    messageId: string,
    status: TriageRecordStatus,
    error?: string,
  ): Promise<void> {
    this.assertOpen();
    validateTenant(tenantId);
    await this.pool.query(
      "UPDATE processed_messages SET status = $1, error = $2 WHERE tenant_id = $3 AND account_id = $3 AND message_id = $4",
      [status, error ?? null, tenantId, messageId],
    );
  }

  async applyRecordAction(
    tenantId: string,
    messageId: string,
    labelsRemoved: string[],
  ): Promise<void> {
    this.assertOpen();
    validateTenant(tenantId);
    await this.pool.query(
      "UPDATE processed_messages SET status = 'applied', labels_removed = $1::jsonb WHERE tenant_id = $2 AND account_id = $2 AND message_id = $3",
      [JSON.stringify(labelsRemoved), tenantId, messageId],
    );
  }

  async appendEvents(tenantId: string, events: AgentEvent[]): Promise<void> {
    this.assertOpen();
    validateTenant(tenantId);
    if (events.length === 0) return;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const e of events) {
        await client.query(
          `INSERT INTO run_events (
            event_id, run_id, parent_run_id, seq, ts, level, source, type, agent, tenant_id, account_id, data_json
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11)
          ON CONFLICT (event_id) DO NOTHING`,
          [
            e.eventId,
            e.runId,
            e.parentRunId ?? null,
            e.seq,
            e.ts,
            e.level,
            e.source,
            e.type,
            e.agent ?? null,
            e.tenantId ?? tenantId,
            JSON.stringify(e.data),
          ],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async listEvents(
    tenantId: string,
    runId: string,
    options?: ListEventsOptions,
  ): Promise<AgentEvent[]> {
    this.assertOpen();
    validateTenant(tenantId);
    const limit = options?.limit ?? 1000;
    const parentRunId = options?.includeDescendants ? runId : null;
    const res = await this.pool.query(
      "SELECT * FROM run_events WHERE tenant_id = $1 AND account_id = $1 AND (run_id = $2 OR parent_run_id = $3) ORDER BY ts ASC, seq ASC LIMIT $4",
      [tenantId, runId, parentRunId, limit],
    );
    return (res.rows as Array<Record<string, unknown>>).map(mapEventRow);
  }

  async maxEventRowid(tenantId: string): Promise<number> {
    this.assertOpen();
    validateTenant(tenantId);
    const res = await this.pool.query(
      "SELECT COALESCE(MAX(event_seq), 0)::bigint AS max_rid FROM run_events WHERE tenant_id = $1 AND account_id = $1",
      [tenantId],
    );
    return Number((res.rows[0] as { max_rid: string | number } | undefined)?.max_rid ?? 0);
  }

  async tailEvents(
    tenantId: string,
    afterRowid: number,
    options?: TailEventsOptions,
  ): Promise<TailEventsResult> {
    this.assertOpen();
    validateTenant(tenantId);
    const limit = options?.limit ?? 500;
    const params: unknown[] = [tenantId, afterRowid];
    let sql =
      "SELECT * FROM run_events WHERE tenant_id = $1 AND account_id = $1 AND event_seq > $2";
    if (options?.runId) {
      params.push(options.runId);
      sql += ` AND run_id = $${params.length}`;
    }
    params.push(limit);
    sql += ` ORDER BY event_seq ASC LIMIT $${params.length}`;
    const res = await this.pool.query(sql, params);
    const rows = res.rows as Array<Record<string, unknown>>;
    if (rows.length === 0) {
      return { events: [], nextRowid: afterRowid };
    }
    const lastRow = rows[rows.length - 1]!;
    return {
      events: rows.map(mapEventRow),
      nextRowid: Number(lastRow.event_seq),
    };
  }

  async pruneEvents(tenantId: string, olderThanIso: string): Promise<number> {
    this.assertOpen();
    validateTenant(tenantId);
    const res = await this.pool.query(
      "DELETE FROM run_events WHERE tenant_id = $1 AND account_id = $1 AND ts < $2",
      [tenantId, olderThanIso],
    );
    return res.rowCount ?? 0;
  }

  async pruneRuns(tenantId: string, olderThanIso: string): Promise<number> {
    this.assertOpen();
    validateTenant(tenantId);
    const res = await this.pool.query(
      "DELETE FROM triage_runs WHERE tenant_id = $1 AND account_id = $1 AND started_at < $2 AND status <> 'running'",
      [tenantId, olderThanIso],
    );
    return res.rowCount ?? 0;
  }

  async listOrphanRuns(tenantId: string, olderThanIso: string): Promise<TriageRunRecord[]> {
    this.assertOpen();
    validateTenant(tenantId);
    const res = await this.pool.query(
      "SELECT * FROM triage_runs WHERE tenant_id = $1 AND account_id = $1 AND status = 'running' AND started_at < $2 ORDER BY started_at ASC",
      [tenantId, olderThanIso],
    );
    return (res.rows as Array<Record<string, unknown>>).map(mapRunRow);
  }

  async reapOrphanRuns(tenantId: string, olderThanIso: string): Promise<TriageRunRecord[]> {
    this.assertOpen();
    validateTenant(tenantId);
    const nowIso = new Date().toISOString();
    const res = await this.pool.query(
      `UPDATE triage_runs SET
         status = 'failed',
         error = COALESCE(error, $3),
         error_kind = 'orphaned',
         finished_at = COALESCE(finished_at, $4)
       WHERE tenant_id = $1 AND account_id = $1 AND status = 'running' AND started_at < $2
       RETURNING *`,
      [
        tenantId,
        olderThanIso,
        "Orphaned: run never recorded a completion before the reaping cutoff",
        nowIso,
      ],
    );
    return (res.rows as Array<Record<string, unknown>>)
      .map(mapRunRow)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  async dropTenant(tenantId: string): Promise<void> {
    this.assertOpen();
    validateTenant(tenantId);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const table of ["processed_messages", "checkpoints", "triage_runs", "run_events"]) {
        await client.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      }
      await client.query("COMMIT");
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async listTenantIds(): Promise<string[]> {
    this.assertOpen();
    const res = await this.pool.query(`
      SELECT DISTINCT tenant_id FROM (
        SELECT tenant_id FROM processed_messages
        UNION SELECT tenant_id FROM checkpoints
        UNION SELECT tenant_id FROM triage_runs
        UNION SELECT tenant_id FROM run_events
      ) t WHERE tenant_id IS NOT NULL ORDER BY tenant_id ASC
    `);
    return (res.rows as Array<{ tenant_id: string }>)
      .map((row) => String(row.tenant_id))
      .filter((id) => isValidTenantId(id));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsPool) {
      await this.pool.end();
    }
  }
}
