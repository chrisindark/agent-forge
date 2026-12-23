/**
 * Storage types for Gmail Assistant tracking and deduplication — Phase 7 of GMAIL_ASSISTANT_AGENT_ROADMAP.md.
 */
import type { AgentEvent } from "../../../core/tracing/events.js";
import type { EmailCategory, EmailImportance, EmailUrgency, SuggestedAction } from "../types.js";

export type TriageRecordStatus = "dry_run" | "applied" | "failed" | "skipped" | "rolled_back";

export interface TriageRecord {
  tenantId: string;
  messageId: string;
  threadId: string;
  runId?: string;
  subject?: string;
  sender?: string;
  receivedAt?: string;
  category: EmailCategory | string;
  importance: EmailImportance | string;
  urgency: EmailUrgency | string;
  actionRequired: boolean;
  suggestedAction?: SuggestedAction | string;
  confidence: number;
  labelsApplied: string[];
  labelsRemoved?: string[];
  retainedInInbox: boolean;
  status: TriageRecordStatus;
  processedAt: string;
  error?: string;
}

export interface TriageRunRecord {
  runId: string;
  tenantId: string;
  command: string;
  query?: string;
  dryRun: boolean;
  allowArchiving: boolean;
  totalScanned: number;
  totalProcessed: number;
  totalSkipped: number;
  status: "running" | "completed" | "failed" | "rolled_back";
  error?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  /** Correlation id of the enclosing run, when this run is nested. */
  parentRunId?: string;
  /** Number of agent-loop steps executed (where known). */
  steps?: number;
  /** Total LLM tokens consumed by the run (where known). */
  totalTokens?: number;
  /** Estimated USD cost of the run's LLM usage (where known). */
  estimatedCostUsd?: number;
  /** Coarse error classification, e.g. "rate_limit" (where known). */
  errorKind?: string;
}

export interface RollbackItemResult {
  messageId: string;
  labelsRestored: string[];
  labelsRemoved: string[];
  success: boolean;
  error?: string;
}

export interface RollbackRunResult {
  runId?: string;
  tenantId: string;
  totalAttempted: number;
  totalRolledBack: number;
  totalFailed: number;
  items: RollbackItemResult[];
}

export interface CheckpointRecord {
  tenantId: string;
  query: string;
  pageToken?: string;
  nextPageToken?: string;
  totalProcessed: number;
  lastMessageDate?: string;
  updatedAt: string;
}

export interface TriageStats {
  tenantId: string;
  totalRecorded: number;
  byCategory: Record<string, number>;
  byStatus: Record<string, number>;
  actionRequiredCount: number;
  importantCount: number;
  urgentCount: number;
  retainedCount?: number;
  archivedCount?: number;
}

export interface ListRecordsOptions {
  limit?: number;
  offset?: number;
  category?: string;
  status?: string;
  search?: string;
  runId?: string;
}

export interface ListEventsOptions {
  /** Also include events from child runs whose parentRunId matches. */
  includeDescendants?: boolean;
  /** Maximum number of events to return (default: 1000). */
  limit?: number;
}

export interface TriageStore {
  init(): Promise<void> | void;
  isProcessed(tenantId: string, messageId: string): Promise<boolean> | boolean;
  filterUnprocessed(tenantId: string, messageIds: string[]): Promise<string[]> | string[];
  recordBatch(records: TriageRecord[]): Promise<void> | void;
  getRecord(
    tenantId: string,
    messageId: string,
  ): Promise<TriageRecord | undefined> | TriageRecord | undefined;
  listRecords?(
    tenantId: string,
    options?: ListRecordsOptions,
  ): Promise<TriageRecord[]> | TriageRecord[];
  countRecords?(tenantId: string, options?: ListRecordsOptions): Promise<number> | number;
  getRecordsByRun?(tenantId: string, runId: string): Promise<TriageRecord[]> | TriageRecord[];
  getStats(tenantId: string): Promise<TriageStats> | TriageStats;
  saveCheckpoint(checkpoint: CheckpointRecord): Promise<void> | void;
  getCheckpoint(
    tenantId: string,
    query: string,
  ): Promise<CheckpointRecord | undefined> | CheckpointRecord | undefined;
  recordRun?(run: TriageRunRecord): Promise<void> | void;
  getRun?(
    tenantId: string,
    runId: string,
  ): Promise<TriageRunRecord | undefined> | TriageRunRecord | undefined;
  listRuns?(tenantId: string, limit?: number): Promise<TriageRunRecord[]> | TriageRunRecord[];
  updateRecordStatus?(
    tenantId: string,
    messageId: string,
    status: TriageRecordStatus,
    error?: string,
  ): Promise<void> | void;
  applyRecordAction?(
    tenantId: string,
    messageId: string,
    labelsRemoved: string[],
  ): Promise<void> | void;
  /**
   * Persists `AgentEvent` envelopes for a run (dedupe-safe upsert by
   * eventId). Implementations must tolerate duplicates and out-of-order
   * appends; `event.tenantId` MUST match the tenantId argument.
   */
  appendEvents?(tenantId: string, events: AgentEvent[]): Promise<void> | void;
  /**
   * Lists persisted events for a run ordered by (ts, seq). With
   * `includeDescendants`, events of child runs (parentRunId = runId) are
   * included, interleaved chronologically.
   */
  listEvents?(
    tenantId: string,
    runId: string,
    options?: ListEventsOptions,
  ): Promise<AgentEvent[]> | AgentEvent[];
  /**
   * Retention: deletes completed run summary rows older than the cutoff for
   * one tenant and returns the number removed.
   */
  pruneRuns?(tenantId: string, olderThanIso: string): Promise<number> | number;
  /**
   * Permanently deletes all stored data for a tenant (records, checkpoints,
   * runs, events; for SQLite also the tenant database files). Used by the
   * disconnect/purge flow.
   */
  dropTenant?(tenantId: string): Promise<void> | void;
  close(): Promise<void> | void;
}
