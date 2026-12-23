/**
 * In-memory TriageStore implementation for hermetic testing and ephemeral runs.
 * Implements the full async TriageStore contract (parity with SQLite/Postgres).
 */
import type { AgentEvent } from "../../../core/tracing/events.js";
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

export class MemoryTriageStore implements TriageStore {
  private records = new Map<string, TriageRecord>();
  private checkpoints = new Map<string, CheckpointRecord>();
  private runs = new Map<string, TriageRunRecord>();
  private events = new Map<string, AgentEvent>();
  private eventRowids = new Map<string, number>();
  private nextEventRowid = 1;

  async init(): Promise<void> {}

  async isProcessed(tenantId: string, messageId: string): Promise<boolean> {
    const rec = this.records.get(`${tenantId}:${messageId}`);
    return rec !== undefined && rec.status !== "failed";
  }

  async filterUnprocessed(tenantId: string, messageIds: string[]): Promise<string[]> {
    return messageIds.filter((id) => {
      const rec = this.records.get(`${tenantId}:${id}`);
      return !rec || rec.status === "failed";
    });
  }

  async recordBatch(records: TriageRecord[]): Promise<void> {
    for (const r of records) {
      this.records.set(`${r.tenantId}:${r.messageId}`, { ...r });
    }
  }

  async getRecord(tenantId: string, messageId: string): Promise<TriageRecord | undefined> {
    const rec = this.records.get(`${tenantId}:${messageId}`);
    return rec ? { ...rec } : undefined;
  }

  async listRecords(tenantId: string, options?: ListRecordsOptions): Promise<TriageRecord[]> {
    let list = Array.from(this.records.values()).filter((r) => r.tenantId === tenantId);
    if (options?.runId) {
      list = list.filter((r) => r.runId === options.runId);
    }
    if (options?.category) {
      list = list.filter((r) => r.category === options.category);
    }
    if (options?.status) {
      list = list.filter((r) => r.status === options.status);
    }
    if (options?.search) {
      const q = options.search.toLowerCase();
      list = list.filter(
        (r) =>
          (r.subject && r.subject.toLowerCase().includes(q)) ||
          (r.sender && r.sender.toLowerCase().includes(q)),
      );
    }
    list.sort((a, b) => new Date(b.processedAt).getTime() - new Date(a.processedAt).getTime());
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? 50;
    return list.slice(offset, offset + limit).map((r) => ({ ...r }));
  }

  async countRecords(tenantId: string, options?: ListRecordsOptions): Promise<number> {
    let list = Array.from(this.records.values()).filter((r) => r.tenantId === tenantId);
    if (options?.runId) {
      list = list.filter((r) => r.runId === options.runId);
    }
    if (options?.category) {
      list = list.filter((r) => r.category === options.category);
    }
    if (options?.status) {
      list = list.filter((r) => r.status === options.status);
    }
    if (options?.search) {
      const q = options.search.toLowerCase();
      list = list.filter(
        (r) =>
          (r.subject && r.subject.toLowerCase().includes(q)) ||
          (r.sender && r.sender.toLowerCase().includes(q)),
      );
    }
    return list.length;
  }

  async getRecordsByRun(tenantId: string, runId: string): Promise<TriageRecord[]> {
    return Array.from(this.records.values())
      .filter((r) => r.tenantId === tenantId && r.runId === runId)
      .sort((a, b) => new Date(a.processedAt).getTime() - new Date(b.processedAt).getTime())
      .map((r) => ({ ...r }));
  }

  async getStats(tenantId: string): Promise<TriageStats> {
    const stats: TriageStats = {
      tenantId,
      totalRecorded: 0,
      byCategory: {},
      byStatus: {},
      actionRequiredCount: 0,
      importantCount: 0,
      urgentCount: 0,
      retainedCount: 0,
      archivedCount: 0,
    };

    for (const r of this.records.values()) {
      if (r.tenantId !== tenantId) continue;
      stats.totalRecorded++;
      stats.byCategory[r.category] = (stats.byCategory[r.category] ?? 0) + 1;
      stats.byStatus[r.status] = (stats.byStatus[r.status] ?? 0) + 1;
      if (r.actionRequired) stats.actionRequiredCount++;
      if (r.importance === "high") stats.importantCount++;
      if (r.urgency === "urgent") stats.urgentCount++;
      if (r.retainedInInbox) {
        stats.retainedCount!++;
      } else {
        stats.archivedCount!++;
      }
    }

    return stats;
  }

  async saveCheckpoint(checkpoint: CheckpointRecord): Promise<void> {
    this.checkpoints.set(`${checkpoint.tenantId}:${checkpoint.query}`, { ...checkpoint });
  }

  async getCheckpoint(tenantId: string, query: string): Promise<CheckpointRecord | undefined> {
    const cp = this.checkpoints.get(`${tenantId}:${query}`);
    return cp ? { ...cp } : undefined;
  }

  async recordRun(run: TriageRunRecord): Promise<void> {
    this.runs.set(`${run.tenantId}:${run.runId}`, { ...run });
  }

  async getRun(tenantId: string, runId: string): Promise<TriageRunRecord | undefined> {
    const r = this.runs.get(`${tenantId}:${runId}`);
    return r ? { ...r } : undefined;
  }

  async listRuns(tenantId: string, limit = 50): Promise<TriageRunRecord[]> {
    return Array.from(this.runs.values())
      .filter((r) => r.tenantId === tenantId)
      .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async updateRecordStatus(
    tenantId: string,
    messageId: string,
    status: TriageRecordStatus,
    error?: string,
  ): Promise<void> {
    const rec = this.records.get(`${tenantId}:${messageId}`);
    if (rec) {
      rec.status = status;
      if (error !== undefined) rec.error = error;
    }
  }

  async applyRecordAction(
    tenantId: string,
    messageId: string,
    labelsRemoved: string[],
  ): Promise<void> {
    const rec = this.records.get(`${tenantId}:${messageId}`);
    if (rec) {
      rec.status = "applied";
      rec.labelsRemoved = labelsRemoved;
    }
  }

  async appendEvents(tenantId: string, events: AgentEvent[]): Promise<void> {
    for (const e of events) {
      // Dedupe-safe upsert by eventId (SQLite ON CONFLICT DO NOTHING parity).
      if (this.events.has(e.eventId)) continue;
      this.events.set(e.eventId, { ...e, tenantId });
      this.eventRowids.set(e.eventId, this.nextEventRowid++);
    }
  }

  async listEvents(
    tenantId: string,
    runId: string,
    options?: ListEventsOptions,
  ): Promise<AgentEvent[]> {
    const limit = options?.limit ?? 1000;
    return Array.from(this.events.values())
      .filter(
        (e) =>
          e.tenantId === tenantId &&
          (e.runId === runId || (options?.includeDescendants && e.parentRunId === runId)),
      )
      .sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime() || a.seq - b.seq)
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }

  async maxEventRowid(tenantId: string): Promise<number> {
    let max = 0;
    for (const event of this.events.values()) {
      if (event.tenantId !== tenantId) continue;
      const rid = this.eventRowids.get(event.eventId) ?? 0;
      if (rid > max) max = rid;
    }
    return max;
  }

  async tailEvents(
    tenantId: string,
    afterRowid: number,
    options?: TailEventsOptions,
  ): Promise<TailEventsResult> {
    const limit = options?.limit ?? 500;
    const rows = Array.from(this.events.values())
      .map((event) => ({ event, rowid: this.eventRowids.get(event.eventId) ?? 0 }))
      .filter(
        ({ event, rowid }) =>
          event.tenantId === tenantId &&
          rowid > afterRowid &&
          (!options?.runId || event.runId === options.runId),
      )
      .sort((a, b) => a.rowid - b.rowid)
      .slice(0, limit);
    if (rows.length === 0) {
      return { events: [], nextRowid: afterRowid };
    }
    return {
      events: rows.map(({ event }) => ({ ...event })),
      nextRowid: rows[rows.length - 1]!.rowid,
    };
  }

  async pruneEvents(tenantId: string, olderThanIso: string): Promise<number> {
    let removed = 0;
    for (const [eventId, event] of Array.from(this.events.entries())) {
      if (event.tenantId !== tenantId || event.ts >= olderThanIso) continue;
      this.events.delete(eventId);
      this.eventRowids.delete(eventId);
      removed++;
    }
    return removed;
  }

  async pruneRuns(tenantId: string, olderThanIso: string): Promise<number> {
    const cutoffMs = new Date(olderThanIso).getTime();
    let removed = 0;
    for (const [key, run] of Array.from(this.runs.entries())) {
      if (run.tenantId !== tenantId || run.status === "running") continue;
      const started = new Date(run.startedAt).getTime();
      if (!Number.isNaN(started) && started < cutoffMs) {
        this.runs.delete(key);
        removed++;
      }
    }
    return removed;
  }

  async listOrphanRuns(tenantId: string, olderThanIso: string): Promise<TriageRunRecord[]> {
    const cutoffMs = new Date(olderThanIso).getTime();
    return Array.from(this.runs.values())
      .filter(
        (r) =>
          r.tenantId === tenantId &&
          r.status === "running" &&
          new Date(r.startedAt).getTime() < cutoffMs,
      )
      .sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime())
      .map((r) => ({ ...r }));
  }

  async reapOrphanRuns(tenantId: string, olderThanIso: string): Promise<TriageRunRecord[]> {
    const orphans = await this.listOrphanRuns(tenantId, olderThanIso);
    const nowIso = new Date().toISOString();
    const reaped: TriageRunRecord[] = [];
    for (const orphan of orphans) {
      const key = `${orphan.tenantId}:${orphan.runId}`;
      const run = this.runs.get(key);
      if (!run || run.status !== "running") continue;
      run.status = "failed";
      run.error ??= "Orphaned: run never recorded a completion before the reaping cutoff";
      run.errorKind = "orphaned";
      run.finishedAt ??= nowIso;
      reaped.push({ ...run });
    }
    return reaped;
  }

  async dropTenant(tenantId: string): Promise<void> {
    const prefix = `${tenantId}:`;
    for (const key of Array.from(this.records.keys())) {
      if (key.startsWith(prefix)) this.records.delete(key);
    }
    for (const key of Array.from(this.checkpoints.keys())) {
      if (key.startsWith(prefix)) this.checkpoints.delete(key);
    }
    for (const key of Array.from(this.runs.keys())) {
      if (key.startsWith(prefix)) this.runs.delete(key);
    }
    for (const [eventId, event] of Array.from(this.events.entries())) {
      if (event.tenantId === tenantId) {
        this.events.delete(eventId);
        this.eventRowids.delete(eventId);
      }
    }
  }

  async listTenantIds(): Promise<string[]> {
    const ids = new Set<string>();
    for (const r of this.records.values()) ids.add(r.tenantId);
    for (const cp of this.checkpoints.values()) ids.add(cp.tenantId);
    for (const run of this.runs.values()) ids.add(run.tenantId);
    for (const event of this.events.values()) {
      if (event.tenantId) ids.add(event.tenantId);
    }
    return Array.from(ids).sort();
  }

  async close(): Promise<void> {
    this.records.clear();
    this.checkpoints.clear();
    this.runs.clear();
    this.events.clear();
    this.eventRowids.clear();
    this.nextEventRowid = 1;
  }
}
