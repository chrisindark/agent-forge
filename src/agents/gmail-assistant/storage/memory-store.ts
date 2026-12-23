/**
 * In-memory TriageStore implementation for hermetic testing and ephemeral runs.
 */
import type { AgentEvent } from "../../../core/tracing/events.js";
import type {
  CheckpointRecord,
  ListEventsOptions,
  ListRecordsOptions,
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

  init(): void {}

  isProcessed(tenantId: string, messageId: string): boolean {
    const rec = this.records.get(`${tenantId}:${messageId}`);
    return rec !== undefined && rec.status !== "failed";
  }

  filterUnprocessed(tenantId: string, messageIds: string[]): string[] {
    return messageIds.filter((id) => {
      const rec = this.records.get(`${tenantId}:${id}`);
      return !rec || rec.status === "failed";
    });
  }

  recordBatch(records: TriageRecord[]): void {
    for (const r of records) {
      this.records.set(`${r.tenantId}:${r.messageId}`, { ...r });
    }
  }

  getRecord(tenantId: string, messageId: string): TriageRecord | undefined {
    const rec = this.records.get(`${tenantId}:${messageId}`);
    return rec ? { ...rec } : undefined;
  }

  listRecords(tenantId: string, options?: ListRecordsOptions): TriageRecord[] {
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
    return list.slice(offset, offset + limit);
  }

  countRecords(tenantId: string, options?: ListRecordsOptions): number {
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

  getRecordsByRun(tenantId: string, runId: string): TriageRecord[] {
    return Array.from(this.records.values())
      .filter((r) => r.tenantId === tenantId && r.runId === runId)
      .sort((a, b) => new Date(a.processedAt).getTime() - new Date(b.processedAt).getTime());
  }

  getStats(tenantId: string): TriageStats {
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

  saveCheckpoint(checkpoint: CheckpointRecord): void {
    this.checkpoints.set(`${checkpoint.tenantId}:${checkpoint.query}`, { ...checkpoint });
  }

  getCheckpoint(tenantId: string, query: string): CheckpointRecord | undefined {
    const cp = this.checkpoints.get(`${tenantId}:${query}`);
    return cp ? { ...cp } : undefined;
  }

  recordRun(run: TriageRunRecord): void {
    this.runs.set(`${run.tenantId}:${run.runId}`, { ...run });
  }

  getRun(tenantId: string, runId: string): TriageRunRecord | undefined {
    const r = this.runs.get(`${tenantId}:${runId}`);
    return r ? { ...r } : undefined;
  }

  listRuns(tenantId: string, limit = 50): TriageRunRecord[] {
    return Array.from(this.runs.values())
      .filter((r) => r.tenantId === tenantId)
      .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
      .slice(0, limit);
  }

  updateRecordStatus(
    tenantId: string,
    messageId: string,
    status: TriageRecordStatus,
    error?: string,
  ): void {
    const rec = this.records.get(`${tenantId}:${messageId}`);
    if (rec) {
      rec.status = status;
      if (error !== undefined) rec.error = error;
    }
  }

  applyRecordAction(tenantId: string, messageId: string, labelsRemoved: string[]): void {
    const rec = this.records.get(`${tenantId}:${messageId}`);
    if (rec) {
      rec.status = "applied";
      rec.labelsRemoved = labelsRemoved;
    }
  }

  appendEvents(tenantId: string, events: AgentEvent[]): void {
    for (const e of events) {
      // Dedupe-safe upsert by eventId (same semantics as the SQLite store).
      this.events.set(e.eventId, { ...e, tenantId });
    }
  }

  listEvents(tenantId: string, runId: string, options?: ListEventsOptions): AgentEvent[] {
    const limit = options?.limit ?? 1000;
    return Array.from(this.events.values())
      .filter(
        (e) =>
          e.tenantId === tenantId &&
          (e.runId === runId || (options?.includeDescendants && e.parentRunId === runId)),
      )
      .sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime() || a.seq - b.seq)
      .slice(0, limit);
  }

  pruneRuns(tenantId: string, olderThanIso: string): number {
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

  dropTenant(tenantId: string): void {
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
      if (event.tenantId === tenantId) this.events.delete(eventId);
    }
  }

  close(): void {
    this.records.clear();
    this.checkpoints.clear();
    this.runs.clear();
    this.events.clear();
  }
}
