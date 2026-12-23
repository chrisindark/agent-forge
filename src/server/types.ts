/**
 * Studio Server types — Milestone 6 (M6).
 */
import type { IncomingMessage } from "node:http";
import type { AppConfig } from "../core/config.js";
import type { CleanupRunReport } from "../agents/gmail-assistant/cleanup-runner.js";
import type { GmailAccountSummary } from "../tools/gmail/account-store.js";
import type { UsageAmounts, UsageLimits, UsageViolation } from "../core/usage-ledger.js";
import type { RateLimitRule, StudioRateLimitAction } from "./rate-limiter.js";
import type { TriageStore } from "../agents/gmail-assistant/storage/types.js";

/**
 * Authenticated caller identity for Studio.
 *
 * Tenant access is always derived from this principal, never from a
 * client-supplied `tenantId`/`accountId`. `tenantIds: "*"` is reserved for the
 * local-admin mode (loopback + optional shared token / localhost CLI); public
 * deployments must supply per-user principals via `StudioAuthenticator`.
 */
export interface StudioPrincipal {
  /** Stable authenticated user identifier (e.g. Supabase auth user id). */
  userId: string;
  /** Tenant/account IDs this principal may access, or "*" for local-admin only. */
  tenantIds: readonly string[] | "*";
  /** Local-admin privileges (global run traces, process scheduler, all accounts). */
  isAdmin?: boolean;
}

/**
 * Resolves the authenticated principal for one request (e.g. verifies a
 * Supabase session cookie/JWT). Returning `undefined` yields `401`.
 */
export type StudioAuthenticator = (
  req: IncomingMessage,
) => StudioPrincipal | undefined | Promise<StudioPrincipal | undefined>;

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
   * Inject the TriageStore implementation (defaults to local per-tenant
   * `SqliteTriageStore`). Hosted/Postgres stores implement the same async
   * `TriageStore` contract.
   */
  store?: TriageStore;
  /**
   * Retention for persisted events (`run_events`): events older than this many
   * days are pruned from every discovered tenant DB on startup and by the
   * periodic retention job. Default: 30 days. Explicit `0` disables.
   */
  eventRetentionDays?: number;
  /**
   * Retention for run summaries (`triage_runs` + global `runs.jsonl`).
   * Default: 90 days. Explicit `0` disables.
   */
  runRetentionDays?: number;
  /** Interval for the background retention deletion job (default 6h; 0 disables timer). */
  retentionIntervalMs?: number;
  /**
   * Per-action sliding-window rate limits (defaults in
   * `DEFAULT_STUDIO_RATE_LIMITS`). Overrides merge over the defaults.
   */
  rateLimits?: Partial<Record<StudioRateLimitAction, RateLimitRule>>;
  /**
   * Per-user usage/quota limits (defaults in `DEFAULT_USAGE_LIMITS`). Overrides
   * merge over the defaults; daily/monthly LLM tokens, cost USD and Gmail calls.
   */
  usageLimits?: Partial<UsageLimits>;
  /**
   * Maximum accepted JSON request body size in bytes (default 1 MiB, floor
   * 1 KiB). Larger bodies are rejected with `413 Payload Too Large`.
   */
  maxBodyBytes?: number;
  /**
   * Per-request authenticator for public/multi-user deployments. When set, the
   * returned principal's `tenantIds` authorize every tenant-scoped route.
   * Public (non-loopback) Studio requires this hook; shared-token mode is
   * local-admin only.
   */
  authenticator?: StudioAuthenticator;
  /**
   * Explicit OAuth redirect URI (defaults to `GMAIL_REDIRECT_URI`). Non-loopback
   * hosts must be https:// and the path must be `/auth/google/callback`; public
   * Studio requires this to be configured. Local dev falls back to
   * `http://localhost:<port>/auth/google/callback`.
   */
  redirectUri?: string;
  /**
   * Legacy shared access token for **local-admin** mode (defaults to
   * `STUDIO_AUTH_TOKEN`). When set on a loopback-bound server, every route
   * except the static dashboard shell and the OAuth callback requires
   * `Authorization: Bearer <token>` or the `studio_token` cookie. This is a
   * single shared admin secret, not per-user identity; it is rejected for
   * non-loopback binds in favor of `authenticator`.
   */
  authToken?: string;
}

export interface StudioUsageState {
  userId: string;
  day: string;
  month: string;
  daily: UsageAmounts;
  monthly: UsageAmounts;
  limits: UsageLimits;
  allowed: boolean;
  violations: UsageViolation[];
}

export interface StudioStatusResponse {
  ok: boolean;
  version: string;
  provider: string;
  model: string;
  llmBaseUrl: string;
  llmConfigured: boolean;
  gmailConfigured: boolean;
  oauthClientConfigured: boolean;
  activeAccountId: string;
  activeAccountLabel: string;
  activeEmailAddress?: string;
  accountCount: number;
  dataDir: string;
  /** Current authenticated user's daily/monthly usage and budget state. */
  usage?: StudioUsageState;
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
  /** Optional operator-supplied reason recorded in the audit log. */
  reason?: string;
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
  /** Optional operator-supplied reason recorded in the audit log. */
  reason?: string;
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
  /** Optional operator-supplied reason recorded in the audit log. */
  reason?: string;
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
