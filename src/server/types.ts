/**
 * Studio Server types — Milestone 6 (M6).
 */
import type { AppConfig } from "../core/config.js";
import type { CleanupRunReport } from "../agents/gmail-assistant/cleanup-runner.js";
import type { GmailAccountSummary } from "../tools/gmail/account-store.js";

export interface StudioServerOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  config?: AppConfig;
  /** Injectable fetch for testing Gmail/OAuth/Gateway calls hermetically. */
  fetchImpl?: typeof fetch;
  /** Poll interval (ms) for the SSE event stream tail of `run_events`. */
  ssePollMs?: number;
  /**
   * Retention for persisted events (`run_events`): on start(), events older
   * than this many days are pruned from every discovered tenant DB.
   * Disabled (0/undefined) by default — history is kept until pruned.
   */
  eventRetentionDays?: number;
  /**
   * Maximum accepted JSON request body size in bytes (default 1 MiB, floor
   * 1 KiB). Larger bodies are rejected with `413 Payload Too Large`.
   */
  maxBodyBytes?: number;
  /**
   * Shared access token for the control plane (defaults to
   * `STUDIO_AUTH_TOKEN`). When set, every route except the static dashboard
   * shell and the OAuth callback requires `Authorization: Bearer <token>` or
   * the `studio_token` cookie. Empty/unset keeps Studio open to local callers.
   */
  authToken?: string;
}

export interface StudioStatusResponse {
  ok: boolean;
  version: string;
  provider: string;
  model: string;
  gatewayUrl: string;
  gatewayHealthy: boolean;
  gmailConfigured: boolean;
  oauthClientConfigured: boolean;
  activeAccountId: string;
  activeAccountLabel: string;
  activeEmailAddress?: string;
  accountCount: number;
  dataDir: string;
}

export interface StudioAccountSummary extends GmailAccountSummary {
  dbPath: string;
  recordCount: number;
}

export interface StudioTenantSummary {
  id: string;
  label?: string;
  emailAddress?: string;
  configured?: boolean;
  isActive?: boolean;
  dbPath: string;
  recordCount: number;
}

export interface CleanupRunRequest {
  accountId?: string;
  tenantId?: string;
  batchSize?: number;
  maxTotalMessages?: number;
  query?: string;
  dryRun?: boolean;
  resume?: boolean;
  delayMs?: number;
  allowArchiving?: boolean;
}

export interface StudioProgressEvent {
  type: "progress" | "llm_call" | "finished" | "error";
  batchNumber?: number;
  totalScanned?: number;
  totalSkipped?: number;
  totalProcessed?: number;
  currentPageToken?: string;
  step?: number;
  model?: string;
  latencyMs?: number;
  tokens?: number;
  report?: CleanupRunReport;
  error?: string;
}

export interface ApproveActionRequest {
  accountId?: string;
  tenantId?: string;
  messageId: string;
}

export interface ApproveActionResult {
  ok: boolean;
  messageId: string;
  labelsApplied?: string[];
  labelsRemoved?: string[];
  error?: string;
}

export interface StudioSchedulerOptions {
  /** Fixed interval between runs. Ignored when `schedule` is given. */
  intervalMinutes?: number;
  /** Five-field cron expression (local time), e.g. `"0 8 * * 1-5"`. */
  schedule?: string;
  accountId?: string;
  tenantId?: string;
  batchSize?: number;
  maxTotalMessages?: number;
  query?: string;
  dryRun?: boolean;
  allowArchiving?: boolean;
}

export interface StudioSchedulerStatus {
  running: boolean;
  intervalMinutes: number;
  /** Cron expression driving the scheduler, when one was configured. */
  schedule?: string;
  tenantId: string;
  accountId: string;
  emailAddress?: string;
  batchSize: number;
  maxTotalMessages: number;
  query: string;
  dryRun: boolean;
  allowArchiving: boolean;
  lastRunAt?: string;
  nextRunAt?: string;
  /** Ticks skipped because the previous run was still executing. */
  skippedRuns: number;
  lastSkippedAt?: string;
  lastReport?: CleanupRunReport;
  lastError?: string;
}
