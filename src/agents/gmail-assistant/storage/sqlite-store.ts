/**
 * SQLite-backed TriageStore with tenant isolation — Phase 7 of GMAIL_ASSISTANT_AGENT_ROADMAP.md.
 *
 * Uses `better-sqlite3` for sub-millisecond deduplication checks, WAL mode,
 * and file-per-tenant physical isolation without experimental runtime warnings.
 */
import Database from "better-sqlite3";
import { existsSync, mkdirSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { AgentEvent, AgentEventSink } from "../../../core/tracing/events.js";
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

export interface SqliteTriageStoreOptions {
  /** Directory where tenant sqlite databases are stored (default: "./data/tenants"). */
  baseDir?: string;
  /** Specific database file path or ":memory:" to override per-tenant file resolution. */
  dbPath?: string;
}

import { isValidTenantId } from "./tenant.js";

export { isValidTenantId } from "./tenant.js";

interface TenantDbConnection {
  db: Database.Database;
  stmtIsProcessed: Database.Statement;
  stmtInsertRecord: Database.Statement;
  stmtGetRecord: Database.Statement;
  stmtGetStats: Database.Statement;
  stmtSaveCheckpoint: Database.Statement;
  stmtGetCheckpoint: Database.Statement;
  stmtInsertRun: Database.Statement;
  stmtGetRun: Database.Statement;
  stmtListRuns: Database.Statement;
  stmtUpdateRecordStatus: Database.Statement;
  stmtGetRecordsByRun: Database.Statement;
  stmtAppendEvent: Database.Statement;
  stmtListEvents: Database.Statement;
  stmtListEventsTree: Database.Statement;
  stmtTailEvents: Database.Statement;
  stmtTailEventsRun: Database.Statement;
  stmtMaxEventRowid: Database.Statement;
  stmtPruneEvents: Database.Statement;
  stmtListOrphanRuns: Database.Statement;
  stmtReapOrphanRun: Database.Statement;
  insertMany: Database.Transaction<(records: TriageRecord[]) => void>;
  appendEventsMany: Database.Transaction<(events: AgentEvent[]) => void>;
  reapOrphansTransaction: Database.Transaction<
    (tenantId: string, olderThanIso: string) => Record<string, unknown>[]
  >;
}

export class SqliteTriageStore implements TriageStore {
  private readonly baseDir: string;
  private readonly dbPath?: string;
  private readonly connections = new Map<string, TenantDbConnection>();
  /** Once closed, the store stays closed: late work must not reopen a handle. */
  private closed = false;

  constructor(opts?: SqliteTriageStoreOptions) {
    this.baseDir = opts?.baseDir ?? "./data/tenants";
    this.dbPath = opts?.dbPath;
  }

  async init(): Promise<void> {
    // If a static dbPath was provided, open it eagerly
    if (this.dbPath) {
      this.getConn("default");
    }
  }

  private getConn(tenantId: string): TenantDbConnection {
    if (!isValidTenantId(tenantId)) {
      throw new Error(`Invalid tenant identifier: "${tenantId}"`);
    }
    if (this.closed) {
      throw new Error("Triage store is closed; refusing to reopen a connection.");
    }
    const existing = this.connections.get(tenantId);
    if (existing) {
      return existing;
    }

    let filePath = this.dbPath;
    if (!filePath) {
      const candidate1 = resolve(this.baseDir, tenantId, "triage.db");
      const candidate2 = resolve(this.baseDir, "tenants", tenantId, "triage.db");
      if (!existsSync(candidate1) && existsSync(candidate2)) {
        filePath = candidate2;
      } else {
        filePath = candidate1;
      }
    }
    if (filePath !== ":memory:") {
      mkdirSync(dirname(filePath), { recursive: true });
    }

    const db = new Database(filePath);

    if (filePath !== ":memory:") {
      db.pragma("journal_mode = WAL");
      db.pragma("synchronous = NORMAL");
    }
    // Tolerate concurrent writers (CLI sink vs Studio server on the same DB).
    db.pragma("busy_timeout = 5000");

    // Initialize Schema
    db.exec(`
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
        action_required INTEGER NOT NULL,
        suggested_action TEXT,
        confidence REAL NOT NULL,
        labels_applied TEXT NOT NULL,
        labels_removed TEXT DEFAULT '[]',
        retained_in_inbox INTEGER NOT NULL,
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
        dry_run INTEGER NOT NULL,
        allow_archiving INTEGER NOT NULL,
        total_scanned INTEGER NOT NULL DEFAULT 0,
        total_processed INTEGER NOT NULL DEFAULT 0,
        total_skipped INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        error TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER
      );

      CREATE TABLE IF NOT EXISTS run_events (
        event_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        parent_run_id TEXT,
        seq INTEGER NOT NULL,
        ts TEXT NOT NULL,
        level TEXT NOT NULL,
        source TEXT NOT NULL,
        type TEXT NOT NULL,
        agent TEXT,
        tenant_id TEXT,
        data_json TEXT NOT NULL
      );
    `);

    // Safely migrate existing tables if columns do not exist
    try {
      db.exec("ALTER TABLE processed_messages ADD COLUMN run_id TEXT");
    } catch {
      // Column already exists
    }
    try {
      db.exec("ALTER TABLE processed_messages ADD COLUMN labels_removed TEXT DEFAULT '[]'");
    } catch {
      // Column already exists
    }
    try {
      db.exec("ALTER TABLE triage_runs ADD COLUMN parent_run_id TEXT");
    } catch {
      // Column already exists
    }
    try {
      db.exec("ALTER TABLE triage_runs ADD COLUMN steps INTEGER");
    } catch {
      // Column already exists
    }
    try {
      db.exec("ALTER TABLE triage_runs ADD COLUMN total_tokens INTEGER");
    } catch {
      // Column already exists
    }
    try {
      db.exec("ALTER TABLE triage_runs ADD COLUMN estimated_cost_usd REAL");
    } catch {
      // Column already exists
    }
    try {
      db.exec("ALTER TABLE triage_runs ADD COLUMN error_kind TEXT");
    } catch {
      // Column already exists
    }

    // Create indexes after ensuring columns exist
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tenant_status ON processed_messages (tenant_id, status);
      CREATE INDEX IF NOT EXISTS idx_tenant_category ON processed_messages (tenant_id, category);
      CREATE INDEX IF NOT EXISTS idx_tenant_processed_at ON processed_messages (tenant_id, processed_at);
      CREATE INDEX IF NOT EXISTS idx_tenant_run_id ON processed_messages (tenant_id, run_id);
      CREATE INDEX IF NOT EXISTS idx_runs_tenant ON triage_runs (tenant_id, started_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_run_events_run_seq ON run_events (run_id, seq);
      CREATE INDEX IF NOT EXISTS idx_run_events_ts ON run_events (ts);
      CREATE INDEX IF NOT EXISTS idx_run_events_parent ON run_events (parent_run_id);
    `);

    // Prepare Statements
    const stmtIsProcessed = db.prepare(
      "SELECT 1 FROM processed_messages WHERE tenant_id = ? AND message_id = ? AND status <> 'failed' LIMIT 1",
    );

    const stmtInsertRecord = db.prepare(`
      INSERT INTO processed_messages (
        tenant_id, message_id, thread_id, run_id, subject, sender, received_at,
        category, importance, urgency, action_required, suggested_action,
        confidence, labels_applied, labels_removed, retained_in_inbox, status, processed_at, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, message_id) DO UPDATE SET
        thread_id = excluded.thread_id,
        run_id = COALESCE(excluded.run_id, processed_messages.run_id),
        subject = excluded.subject,
        sender = excluded.sender,
        received_at = excluded.received_at,
        category = excluded.category,
        importance = excluded.importance,
        urgency = excluded.urgency,
        action_required = excluded.action_required,
        suggested_action = excluded.suggested_action,
        confidence = excluded.confidence,
        labels_applied = excluded.labels_applied,
        labels_removed = excluded.labels_removed,
        retained_in_inbox = excluded.retained_in_inbox,
        status = excluded.status,
        processed_at = excluded.processed_at,
        error = excluded.error
    `);

    const stmtGetRecord = db.prepare(
      "SELECT * FROM processed_messages WHERE tenant_id = ? AND message_id = ? LIMIT 1",
    );

    const stmtGetStats = db.prepare(
      "SELECT category, status, action_required, importance, urgency, retained_in_inbox FROM processed_messages WHERE tenant_id = ?",
    );

    const stmtSaveCheckpoint = db.prepare(`
      INSERT INTO checkpoints (
        tenant_id, query, page_token, next_page_token, total_processed, last_message_date, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, query) DO UPDATE SET
        page_token = excluded.page_token,
        next_page_token = excluded.next_page_token,
        total_processed = excluded.total_processed,
        last_message_date = excluded.last_message_date,
        updated_at = excluded.updated_at
    `);

    const stmtGetCheckpoint = db.prepare(
      "SELECT * FROM checkpoints WHERE tenant_id = ? AND query = ? LIMIT 1",
    );

    const stmtInsertRun = db.prepare(`
      INSERT INTO triage_runs (
        run_id, tenant_id, command, query, dry_run, allow_archiving,
        total_scanned, total_processed, total_skipped, status, error,
        started_at, finished_at, duration_ms,
        parent_run_id, steps, total_tokens, estimated_cost_usd, error_kind
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        total_scanned = excluded.total_scanned,
        total_processed = excluded.total_processed,
        total_skipped = excluded.total_skipped,
        status = excluded.status,
        error = excluded.error,
        finished_at = excluded.finished_at,
        duration_ms = excluded.duration_ms,
        parent_run_id = COALESCE(excluded.parent_run_id, triage_runs.parent_run_id),
        steps = COALESCE(excluded.steps, triage_runs.steps),
        total_tokens = COALESCE(excluded.total_tokens, triage_runs.total_tokens),
        estimated_cost_usd = COALESCE(excluded.estimated_cost_usd, triage_runs.estimated_cost_usd),
        error_kind = COALESCE(excluded.error_kind, triage_runs.error_kind)
    `);

    const stmtGetRun = db.prepare(
      "SELECT * FROM triage_runs WHERE tenant_id = ? AND run_id = ? LIMIT 1",
    );

    const stmtListRuns = db.prepare(
      "SELECT * FROM triage_runs WHERE tenant_id = ? ORDER BY started_at DESC LIMIT ?",
    );

    const stmtUpdateRecordStatus = db.prepare(
      "UPDATE processed_messages SET status = ?, error = ? WHERE tenant_id = ? AND message_id = ?",
    );

    const stmtGetRecordsByRun = db.prepare(
      "SELECT * FROM processed_messages WHERE tenant_id = ? AND run_id = ? ORDER BY processed_at ASC",
    );

    const stmtAppendEvent = db.prepare(`
      INSERT INTO run_events (
        event_id, run_id, parent_run_id, seq, ts, level, source, type, agent, tenant_id, data_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id) DO NOTHING
    `);

    const stmtListEvents = db.prepare(
      "SELECT * FROM run_events WHERE tenant_id = ? AND run_id = ? ORDER BY ts ASC, seq ASC LIMIT ?",
    );

    const stmtListEventsTree = db.prepare(
      "SELECT * FROM run_events WHERE tenant_id = ? AND (run_id = ? OR parent_run_id = ?) ORDER BY ts ASC, seq ASC LIMIT ?",
    );

    const stmtTailEvents = db.prepare(`
      SELECT rowid AS _rid, event_id, run_id, parent_run_id, seq, ts, level, source, type, agent, tenant_id, data_json
      FROM run_events WHERE tenant_id = ? AND rowid > ? ORDER BY rowid ASC LIMIT ?
    `);

    const stmtTailEventsRun = db.prepare(`
      SELECT rowid AS _rid, event_id, run_id, parent_run_id, seq, ts, level, source, type, agent, tenant_id, data_json
      FROM run_events WHERE tenant_id = ? AND rowid > ? AND run_id = ? ORDER BY rowid ASC LIMIT ?
    `);

    const stmtMaxEventRowid = db.prepare(
      "SELECT COALESCE(MAX(rowid), 0) AS max_rid FROM run_events WHERE tenant_id = ?",
    );

    const stmtPruneEvents = db.prepare("DELETE FROM run_events WHERE tenant_id = ? AND ts < ?");

    const stmtListOrphanRuns = db.prepare(
      "SELECT * FROM triage_runs WHERE tenant_id = ? AND status = 'running' AND started_at < ? ORDER BY started_at ASC",
    );

    const stmtReapOrphanRun = db.prepare(`
      UPDATE triage_runs SET
        status = 'failed',
        error = COALESCE(error, ?),
        error_kind = 'orphaned',
        finished_at = COALESCE(finished_at, ?)
      WHERE tenant_id = ? AND run_id = ? AND status = 'running'
    `);

    const reapOrphansTransaction = db.transaction((tenantId: string, olderThanIso: string) => {
      const rows = stmtListOrphanRuns.all(tenantId, olderThanIso) as Record<string, unknown>[];
      const nowIso = new Date().toISOString();
      const reaped: Record<string, unknown>[] = [];
      for (const row of rows) {
        stmtReapOrphanRun.run(
          "Orphaned: run never recorded a completion before the reaping cutoff",
          nowIso,
          tenantId,
          String(row.run_id),
        );
        const updated = stmtGetRun.get(tenantId, String(row.run_id)) as
          Record<string, unknown> | undefined;
        if (updated) reaped.push(updated);
      }
      return reaped;
    });

    const insertMany = db.transaction((records: TriageRecord[]) => {
      for (const r of records) {
        stmtInsertRecord.run(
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
          r.actionRequired ? 1 : 0,
          r.suggestedAction ?? null,
          r.confidence,
          JSON.stringify(r.labelsApplied),
          JSON.stringify(r.labelsRemoved ?? []),
          r.retainedInInbox ? 1 : 0,
          r.status,
          r.processedAt,
          r.error ?? null,
        );
      }
    });

    const appendEventsMany = db.transaction((events: AgentEvent[]) => {
      for (const e of events) {
        stmtAppendEvent.run(
          e.eventId,
          e.runId,
          e.parentRunId ?? null,
          e.seq,
          e.ts,
          e.level,
          e.source,
          e.type,
          e.agent ?? null,
          e.tenantId ?? null,
          JSON.stringify(e.data),
        );
      }
    });

    const conn: TenantDbConnection = {
      db,
      stmtIsProcessed,
      stmtInsertRecord,
      stmtGetRecord,
      stmtGetStats,
      stmtSaveCheckpoint,
      stmtGetCheckpoint,
      stmtInsertRun,
      stmtGetRun,
      stmtListRuns,
      stmtUpdateRecordStatus,
      stmtGetRecordsByRun,
      stmtAppendEvent,
      stmtListEvents,
      stmtListEventsTree,
      stmtTailEvents,
      stmtTailEventsRun,
      stmtMaxEventRowid,
      stmtPruneEvents,
      stmtListOrphanRuns,
      stmtReapOrphanRun,
      insertMany,
      appendEventsMany,
      reapOrphansTransaction,
    };

    this.connections.set(tenantId, conn);
    return conn;
  }

  async isProcessed(tenantId: string, messageId: string): Promise<boolean> {
    const conn = this.getConn(tenantId);
    const row = conn.stmtIsProcessed.get(tenantId, messageId);
    return row !== undefined;
  }

  async filterUnprocessed(tenantId: string, messageIds: string[]): Promise<string[]> {
    const conn = this.getConn(tenantId);
    return messageIds.filter((id) => conn.stmtIsProcessed.get(tenantId, id) === undefined);
  }

  async recordBatch(records: TriageRecord[]): Promise<void> {
    if (records.length === 0) return;

    // Group by tenantId to minimize connection swaps and transaction boundaries
    const byTenant = new Map<string, TriageRecord[]>();
    for (const r of records) {
      const list = byTenant.get(r.tenantId) ?? [];
      list.push(r);
      byTenant.set(r.tenantId, list);
    }

    for (const [tenantId, tenantRecords] of byTenant.entries()) {
      const conn = this.getConn(tenantId);
      conn.insertMany(tenantRecords);
    }
  }

  private mapRowToRecord(row: Record<string, unknown>): TriageRecord {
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
      actionRequired: Boolean(row.action_required),
      suggestedAction: row.suggested_action ? String(row.suggested_action) : undefined,
      confidence: Number(row.confidence),
      labelsApplied: JSON.parse(String(row.labels_applied || "[]")),
      labelsRemoved: row.labels_removed ? JSON.parse(String(row.labels_removed)) : [],
      retainedInInbox: Boolean(row.retained_in_inbox),
      status: String(row.status) as TriageRecordStatus,
      processedAt: String(row.processed_at),
      error: row.error ? String(row.error) : undefined,
    };
  }

  private mapRowToRun(row: Record<string, unknown>): TriageRunRecord {
    return {
      runId: String(row.run_id),
      tenantId: String(row.tenant_id),
      command: String(row.command),
      query: row.query ? String(row.query) : undefined,
      dryRun: Boolean(row.dry_run),
      allowArchiving: Boolean(row.allow_archiving),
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

  async getRecord(tenantId: string, messageId: string): Promise<TriageRecord | undefined> {
    const conn = this.getConn(tenantId);
    const row = conn.stmtGetRecord.get(tenantId, messageId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return this.mapRowToRecord(row);
  }

  async listRecords(tenantId: string, options?: ListRecordsOptions): Promise<TriageRecord[]> {
    const conn = this.getConn(tenantId);
    let sql = "SELECT * FROM processed_messages WHERE tenant_id = ?";
    const params: unknown[] = [tenantId];

    if (options?.runId) {
      sql += " AND run_id = ?";
      params.push(options.runId);
    }
    if (options?.category) {
      sql += " AND category = ?";
      params.push(options.category);
    }
    if (options?.status) {
      sql += " AND status = ?";
      params.push(options.status);
    }
    if (options?.search) {
      sql += " AND (subject LIKE ? OR sender LIKE ?)";
      const pattern = `%${options.search}%`;
      params.push(pattern, pattern);
    }

    sql += " ORDER BY processed_at DESC";

    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    sql += " LIMIT ? OFFSET ?";
    params.push(limit, offset);

    const rows = conn.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((row) => this.mapRowToRecord(row));
  }

  async countRecords(tenantId: string, options?: ListRecordsOptions): Promise<number> {
    const conn = this.getConn(tenantId);
    let sql = "SELECT COUNT(*) as cnt FROM processed_messages WHERE tenant_id = ?";
    const params: unknown[] = [tenantId];

    if (options?.runId) {
      sql += " AND run_id = ?";
      params.push(options.runId);
    }
    if (options?.category) {
      sql += " AND category = ?";
      params.push(options.category);
    }
    if (options?.status) {
      sql += " AND status = ?";
      params.push(options.status);
    }
    if (options?.search) {
      sql += " AND (subject LIKE ? OR sender LIKE ?)";
      const pattern = `%${options.search}%`;
      params.push(pattern, pattern);
    }

    const row = conn.db.prepare(sql).get(...params) as { cnt: number } | undefined;
    return row ? Number(row.cnt) : 0;
  }

  async getRecordsByRun(tenantId: string, runId: string): Promise<TriageRecord[]> {
    const conn = this.getConn(tenantId);
    const rows = conn.stmtGetRecordsByRun.all(tenantId, runId) as Record<string, unknown>[];
    return rows.map((r) => this.mapRowToRecord(r));
  }

  async recordRun(run: TriageRunRecord): Promise<void> {
    const conn = this.getConn(run.tenantId);
    conn.stmtInsertRun.run(
      run.runId,
      run.tenantId,
      run.command,
      run.query ?? null,
      run.dryRun ? 1 : 0,
      run.allowArchiving ? 1 : 0,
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
    );
  }

  async getRun(tenantId: string, runId: string): Promise<TriageRunRecord | undefined> {
    const conn = this.getConn(tenantId);
    const row = conn.stmtGetRun.get(tenantId, runId) as Record<string, unknown> | undefined;
    return row ? this.mapRowToRun(row) : undefined;
  }

  async listRuns(tenantId: string, limit = 50): Promise<TriageRunRecord[]> {
    const conn = this.getConn(tenantId);
    const rows = conn.stmtListRuns.all(tenantId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapRowToRun(r));
  }

  async updateRecordStatus(
    tenantId: string,
    messageId: string,
    status: TriageRecordStatus,
    error?: string,
  ): Promise<void> {
    const conn = this.getConn(tenantId);
    conn.stmtUpdateRecordStatus.run(status, error ?? null, tenantId, messageId);
  }

  async applyRecordAction(
    tenantId: string,
    messageId: string,
    labelsRemoved: string[],
  ): Promise<void> {
    const conn = this.getConn(tenantId);
    conn.db
      .prepare(
        "UPDATE processed_messages SET status = 'applied', labels_removed = ? WHERE tenant_id = ? AND message_id = ?",
      )
      .run(JSON.stringify(labelsRemoved), tenantId, messageId);
  }

  async appendEvents(tenantId: string, events: AgentEvent[]): Promise<void> {
    if (events.length === 0) return;
    const conn = this.getConn(tenantId);
    conn.appendEventsMany(events);
  }

  async listEvents(
    tenantId: string,
    runId: string,
    options?: ListEventsOptions,
  ): Promise<AgentEvent[]> {
    const conn = this.getConn(tenantId);
    const limit = options?.limit ?? 1000;
    const rows = (
      options?.includeDescendants
        ? conn.stmtListEventsTree.all(tenantId, runId, runId, limit)
        : conn.stmtListEvents.all(tenantId, runId, limit)
    ) as Record<string, unknown>[];
    return rows.map((row) => mapRowToEvent(row));
  }

  /** Highest event rowid for a tenant (SSE tail cursor start position). */
  async maxEventRowid(tenantId: string): Promise<number> {
    const conn = this.getConn(tenantId);
    const row = conn.stmtMaxEventRowid.get(tenantId) as Record<string, unknown> | undefined;
    return row ? Number(row.max_rid) : 0;
  }

  /**
   * Increments the event tail cursor: returns all events with rowid greater
   * than `afterRowid` (optionally filtered to one run) and the next cursor
   * position. Used by the Studio SSE stream to tail the tenant DB.
   */
  async tailEvents(
    tenantId: string,
    afterRowid: number,
    options?: TailEventsOptions,
  ): Promise<TailEventsResult> {
    const conn = this.getConn(tenantId);
    const limit = options?.limit ?? 500;
    const rows = (
      options?.runId
        ? conn.stmtTailEventsRun.all(tenantId, afterRowid, options.runId, limit)
        : conn.stmtTailEvents.all(tenantId, afterRowid, limit)
    ) as Array<Record<string, unknown> & { _rid: number }>;

    if (rows.length === 0) {
      return { events: [], nextRowid: afterRowid };
    }
    const lastRid = Number(rows[rows.length - 1]!._rid);
    return {
      events: rows.map((row) => mapRowToEvent(row)),
      nextRowid: lastRid,
    };
  }

  /**
   * Retention: deletes persisted events with `ts` older than the ISO cutoff
   * for one tenant and returns the number of deleted rows. Run summary rows
   * (`triage_runs`) are intentionally retained — only the high-volume event
   * stream is pruned.
   */
  async pruneEvents(tenantId: string, olderThanIso: string): Promise<number> {
    const conn = this.getConn(tenantId);
    const result = conn.stmtPruneEvents.run(tenantId, olderThanIso);
    return Number(result.changes);
  }

  /**
   * Retention: deletes completed/failed run summary rows older than the ISO
   * cutoff for one tenant and returns the number removed.
   */
  async pruneRuns(tenantId: string, olderThanIso: string): Promise<number> {
    const conn = this.getConn(tenantId);
    const result = conn.db
      .prepare(
        "DELETE FROM triage_runs WHERE tenant_id = ? AND started_at < ? AND status <> 'running'",
      )
      .run(tenantId, olderThanIso);
    return Number(result.changes);
  }

  /**
   * Orphan detection: runs still in `running` status whose `started_at`
   * predates the ISO cutoff (i.e. their process died without recording a
   * completion). Does not modify anything.
   */
  async listOrphanRuns(tenantId: string, olderThanIso: string): Promise<TriageRunRecord[]> {
    const conn = this.getConn(tenantId);
    const rows = conn.stmtListOrphanRuns.all(tenantId, olderThanIso) as Record<string, unknown>[];
    return rows.map((r) => this.mapRowToRun(r));
  }

  /**
   * Reaps orphaned runs: marks every `running` run started before the ISO
   * cutoff as `failed` (`errorKind: "orphaned"`) and returns the affected
   * records in their new state. Idempotent — a second call with the same
   * cutoff reaps nothing.
   */
  async reapOrphanRuns(tenantId: string, olderThanIso: string): Promise<TriageRunRecord[]> {
    const conn = this.getConn(tenantId);
    const reaped = conn.reapOrphansTransaction(tenantId, olderThanIso);
    return reaped.map((r) => this.mapRowToRun(r));
  }

  async getStats(tenantId: string): Promise<TriageStats> {
    const conn = this.getConn(tenantId);
    const rows = conn.stmtGetStats.all(tenantId) as Array<Record<string, unknown>>;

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
      if (r.action_required) stats.actionRequiredCount++;
      if (r.importance === "high") stats.importantCount++;
      if (r.urgency === "urgent") stats.urgentCount++;
      if (r.retained_in_inbox) {
        stats.retainedCount!++;
      } else {
        stats.archivedCount!++;
      }
    }

    return stats;
  }

  async saveCheckpoint(checkpoint: CheckpointRecord): Promise<void> {
    const conn = this.getConn(checkpoint.tenantId);
    conn.stmtSaveCheckpoint.run(
      checkpoint.tenantId,
      checkpoint.query,
      checkpoint.pageToken ?? null,
      checkpoint.nextPageToken ?? null,
      checkpoint.totalProcessed,
      checkpoint.lastMessageDate ?? null,
      checkpoint.updatedAt,
    );
  }

  async getCheckpoint(tenantId: string, query: string): Promise<CheckpointRecord | undefined> {
    const conn = this.getConn(tenantId);
    const row = conn.stmtGetCheckpoint.get(tenantId, query) as Record<string, unknown> | undefined;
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

  /**
   * Permanently removes a tenant's SQLite database (both supported layouts),
   * including WAL/SHM sidecars, after closing its cached connection.
   */
  async dropTenant(tenantId: string): Promise<void> {
    if (!isValidTenantId(tenantId)) {
      throw new Error(`Invalid tenant identifier: "${tenantId}"`);
    }
    if (this.closed) {
      throw new Error("Triage store is closed; refusing to touch tenant files.");
    }
    if (this.dbPath) {
      // Static/shared dbPath (including :memory:): delete this tenant's rows
      // while preserving other tenants in the same database.
      const conn = this.getConn(tenantId);
      const tx = conn.db.transaction(() => {
        for (const table of ["processed_messages", "checkpoints", "triage_runs", "run_events"]) {
          conn.db.prepare(`DELETE FROM ${table} WHERE tenant_id = ?`).run(tenantId);
        }
      });
      tx();
      return;
    }
    const existing = this.connections.get(tenantId);
    if (existing) {
      try {
        existing.db.close();
      } catch {
        // Ignore already closed handles.
      }
      this.connections.delete(tenantId);
    }

    const tenantDirs = [
      resolve(this.baseDir, tenantId),
      resolve(this.baseDir, "tenants", tenantId),
    ];
    for (const dir of tenantDirs) {
      for (const name of ["triage.db", "triage.db-wal", "triage.db-shm"]) {
        rmSync(resolve(dir, name), { force: true });
      }
      try {
        rmdirSync(dir);
      } catch {
        // Not empty / missing — leave directory in place.
      }
    }
    try {
      rmdirSync(resolve(this.baseDir, "tenants"));
    } catch {
      // Parent tenants dir missing or has other tenants.
    }
  }

  async listTenantIds(): Promise<string[]> {
    if (this.closed) {
      throw new Error("Triage store is closed; refusing to inspect tenant files.");
    }
    const ids = new Set<string>();
    if (this.dbPath) {
      // Static file DBs share one file; :memory: opens a separate DB per
      // tenant connection. Query every open connection so tenant ids with
      // actual rows are discovered in both cases.
      for (const conn of this.connections.values()) {
        for (const table of ["processed_messages", "checkpoints", "triage_runs", "run_events"]) {
          const rows = conn.db.prepare(`SELECT DISTINCT tenant_id FROM ${table}`).all() as Array<{
            tenant_id: string;
          }>;
          for (const row of rows) {
            if (row.tenant_id && isValidTenantId(row.tenant_id)) ids.add(row.tenant_id);
          }
        }
      }
    } else {
      for (const id of this.connections.keys()) {
        if (isValidTenantId(id)) ids.add(id);
      }
      for (const dir of [this.baseDir, resolve(this.baseDir, "tenants")]) {
        if (!existsSync(dir)) continue;
        try {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (
              entry.isDirectory() &&
              isValidTenantId(entry.name) &&
              existsSync(resolve(dir, entry.name, "triage.db"))
            ) {
              ids.add(entry.name);
            }
          }
        } catch {
          // Ignore unreadable directories.
        }
      }
    }
    return Array.from(ids).sort();
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const conn of this.connections.values()) {
      try {
        conn.db.close();
      } catch {
        // Ignore already closed databases
      }
    }
    this.connections.clear();
  }
}

function mapRowToEvent(row: Record<string, unknown>): AgentEvent {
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
    data: JSON.parse(String(row.data_json)) as Record<string, unknown>,
  };
}

/**
 * Event sink that persists `AgentEvent` envelopes into the tenant's
 * `run_events` table via a `TriageStore` (SQLite source of truth for Studio).
 *
 * The tenant is taken from the event envelope (`event.tenantId`, set by the
 * `EventPublisher`); sync stores append inline, async results are awaited
 * fire-and-forget — a failing persistence path is diagnostics-only and must
 * never be fatal to the run (the publisher also isolates sync sink throws).
 */
export function createStoreEventSink(store: TriageStore): AgentEventSink {
  return (event) => {
    const result = store.appendEvents(event.tenantId ?? "default", [event]);
    result.catch(() => {
      // Diagnostics-only: event persistence failures never abort the run.
    });
  };
}
