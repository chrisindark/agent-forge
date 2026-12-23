/**
 * Historical inbox cleanup runner with SQLite deduplication and checkpointing — Phase 7.
 *
 * Designed to process large inboxes (8K–40K emails) safely and incrementally:
 * - Deduplicates against local SQLite database (< 0.1ms) before fetching bodies or calling LLM.
 * - Saves pagination checkpoints (`nextPageToken`) to resume seamlessly after stops.
 * - Strictly enforces Phase 6 non-destructive invariants (zero delete, zero unread removal).
 */
import type { TokenUsage, ToolApprovalHandler } from "../../core/types.js";
import { emptyUsage, addUsage } from "../../core/types.js";
import { EventPublisher } from "../../core/tracing/events.js";
import { redactText } from "../../core/redact.js";
import { ToolExecutor } from "../../core/tools/executor.js";
import { ToolRegistry } from "../../core/tools/registry.js";
import {
  GmailError,
  type GmailClient,
  type GmailMessageDetail,
} from "../../tools/gmail/gmail-client.js";
import { createApplyLabelTool, createCreateLabelTool } from "../../tools/gmail/index.js";
import { evaluateInboxPolicy, type PolicyOptions } from "./policy.js";
import { LabelManager } from "./label-manager.js";
import type { ThreadInputForClassification } from "./prompt.js";
import type { EmailClassification, GmailRunOptions } from "./types.js";
import type { GmailClassificationResult } from "./agent.js";
import type { ProcessedEmailRecord, GmailBatchSummary } from "./workflow.js";
import type { TriageStore, TriageRecord } from "./storage/types.js";
import { SqliteTriageStore } from "./storage/sqlite-store.js";

export interface CleanupProgress {
  batchNumber: number;
  totalScanned: number;
  totalSkipped: number;
  totalProcessed: number;
  currentPageToken?: string;
}

export interface InboxCleanupOptions {
  /** Explicit run identifier for correlation and rollback (defaults to generated id). */
  runId?: string;
  /** Tenant identifier for multi-account segregation (default: "default"). */
  tenantId?: string;
  /** Storage backing for deduplication and checkpoints (defaults to SqliteTriageStore). */
  store?: TriageStore;
  /** Number of messages to fetch per page (between 1 and 50, default: 20). */
  batchSize?: number;
  /** Maximum total messages to process in this run before stopping (default: 100). */
  maxTotalMessages?: number;
  /** Gmail search query filter (default: "label:INBOX"). */
  query?: string;
  /** When true (default), calculates proposed actions without altering the mailbox. */
  dryRun?: boolean;
  /** When true, allows removing INBOX label for non-actionable safe archive-candidates (default: false). */
  allowArchiving?: boolean;
  /** When true, allows removing UNREAD label for non-actionable safe emails (default: false). */
  allowMarkAsRead?: boolean;
  /** When true (default), resumes from the stored checkpoint for this tenant and query. */
  resumeFromCheckpoint?: boolean;
  /** Specific starting page token, overriding stored checkpoint. */
  pageToken?: string;
  /** Policy configuration overrides. */
  policyOptions?: PolicyOptions;
  /** Optional delay in milliseconds between batches to avoid local load spikes. */
  delayBetweenBatchesMs?: number;
  /** Target requests-per-minute (RPM) rate limit (e.g. 12 or 15). Automatically paces batches. */
  maxRpm?: number;
  /** Max retries when encountering rate limits (429) or transient 503 errors (default: 5). */
  maxRetries?: number;
  /** Base backoff delay in ms for 429/503 retries (default: 5000ms). */
  baseRetryDelayMs?: number;
  /** Progress callback invoked after each batch. */
  onProgress?: (progress: CleanupProgress) => void;
  /** Log / status callback for retry warnings or rate-limit delays. */
  onStatusMessage?: (message: string) => void;
  /**
   * Interval for `run.heartbeat` events during the run (default: 30000ms,
   * 0 disables). Heartbeats stop automatically at `run.finished`.
   */
  heartbeatIntervalMs?: number;
  /** Required for non-dry-run label application; fail-closed when missing. */
  approvalHandler?: ToolApprovalHandler;
  /** Max mutating Gmail operations for this cleanup run. Default: 0 (deny). */
  mutationBudget?: number;
  toolTimeoutMs?: number;
}

export interface CleanupRunReport {
  ok: boolean;
  runId: string;
  tenantId: string;
  dryRun: boolean;
  query: string;
  totalScanned: number;
  totalSkipped: number;
  totalProcessed: number;
  batchesRun: number;
  nextPageToken?: string;
  records: ProcessedEmailRecord[];
  summary: GmailBatchSummary;
  durationMs: number;
  usage: TokenUsage;
  checkpointSaved: boolean;
  error?: string;
}

/**
 * Detects whether an error message indicates an upstream rate limit (429),
 * service degradation / high demand (503), or transient network timeout.
 */
export function isRetryableRateLimitError(errStr?: string): boolean {
  if (!errStr) return false;
  const s = errStr.toLowerCase();
  return (
    s.includes("429") ||
    s.includes("503") ||
    s.includes("rate limit") ||
    s.includes("quota") ||
    s.includes("resource_exhausted") ||
    s.includes("resourceexhausted") ||
    s.includes("high demand") ||
    s.includes("temporarily unavailable") ||
    s.includes("timeout") ||
    s.includes("timed out")
  );
}

/**
 * Runs historical inbox cleanup across multiple batches with deduplication and checkpointing.
 */
export async function runInboxCleanup(
  gmailClient: GmailClient,
  classifier: (
    threads: ThreadInputForClassification[],
    runOpts?: GmailRunOptions,
  ) => Promise<GmailClassificationResult>,
  opts?: InboxCleanupOptions,
  runOpts?: GmailRunOptions,
): Promise<CleanupRunReport> {
  const startedAt = Date.now();
  const runId = opts?.runId ?? `cleanup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tenantId = opts?.tenantId ?? "default";
  const store = opts?.store ?? new SqliteTriageStore();
  await store.init();

  const dryRun = opts?.dryRun ?? true;
  const query = opts?.query ?? "label:INBOX";
  const batchSize = Math.max(1, Math.min(opts?.batchSize ?? 20, 50));
  const maxTotal = opts?.maxTotalMessages ?? 100;
  const resume = opts?.resumeFromCheckpoint ?? true;

  const effectivePolicyOptions: PolicyOptions = {
    ...opts?.policyOptions,
    allowArchiving: opts?.allowArchiving ?? opts?.policyOptions?.allowArchiving ?? false,
    allowMarkAsRead: opts?.allowMarkAsRead ?? opts?.policyOptions?.allowMarkAsRead ?? false,
  };

  const publisher = new EventPublisher({
    runId,
    parentRunId: runOpts?.parentRunId,
    source: "gmail",
    agent: "gmail-assistant",
    tenantId,
    sinks: runOpts?.onAgentEvent ? [runOpts.onAgentEvent] : [],
  });

  if (store.recordRun) {
    await store.recordRun({
      runId,
      tenantId,
      command: "cleanupInbox",
      query,
      dryRun,
      allowArchiving: effectivePolicyOptions.allowArchiving ?? false,
      totalScanned: 0,
      totalProcessed: 0,
      totalSkipped: 0,
      status: "running",
      startedAt: new Date(startedAt).toISOString(),
      parentRunId: runOpts?.parentRunId,
    });
  }

  // 1. Resolve starting checkpoint
  let pageToken: string | undefined = opts?.pageToken;
  let accumulatedProcessed = 0;

  if (pageToken === undefined && resume) {
    const cp = await store.getCheckpoint(tenantId, query);
    if (cp?.nextPageToken) {
      pageToken = cp.nextPageToken;
      accumulatedProcessed = cp.totalProcessed;
    }
  }

  publisher.info("run.started", {
    tenantId,
    query,
    dryRun,
    batchSize,
    maxTotalMessages: maxTotal,
    allowArchiving: effectivePolicyOptions.allowArchiving ?? false,
    resumeFromCheckpoint: resume,
    ...(pageToken !== undefined
      ? { resumedFromPageToken: pageToken, resumedProcessedCount: accumulatedProcessed }
      : {}),
  });

  // Periodic liveness events for long runs; auto-stops at `run.finished`.
  const heartbeatIntervalMs = opts?.heartbeatIntervalMs ?? 30_000;
  publisher.startHeartbeat(heartbeatIntervalMs, () => ({
    totalScanned,
    totalSkipped,
    totalProcessed,
    batchesRun,
  }));

  const allRecords: ProcessedEmailRecord[] = [];
  let totalScanned = 0;
  let totalSkipped = 0;
  let totalProcessed = 0;
  let batchesRun = 0;
  let cumulativeUsage = emptyUsage();

  const summary: GmailBatchSummary = {
    byCategory: {},
    actionRequiredCount: 0,
    importantCount: 0,
    reviewCount: 0,
    archiveCandidateCount: 0,
  };

  const labelManager = !dryRun
    ? new LabelManager(gmailClient, effectivePolicyOptions.taxonomy)
    : undefined;
  if (labelManager) {
    await labelManager.loadLabels(runOpts?.signal);
  }

  // Mutations go through ToolExecutor so approval/budget/timeout/audit semantics apply.
  // Fail closed: explicit approval handler + positive mutation budget required.
  const mutationRegistry = new ToolRegistry();
  mutationRegistry.register(createCreateLabelTool(gmailClient));
  mutationRegistry.register(createApplyLabelTool(gmailClient));
  const mutationBudget = opts?.mutationBudget ?? 0;
  const mutationExecutor = new ToolExecutor(mutationRegistry, {
    defaultTimeoutMs: opts?.toolTimeoutMs ?? 10_000,
    mutationBudget,
    approvalHandler: opts?.approvalHandler,
  });
  const allowMutations = !dryRun && Boolean(opts?.approvalHandler) && mutationBudget > 0;
  const mutationBlockReason =
    !dryRun && !allowMutations
      ? "Mutating label action blocked: explicit approval handler and mutation budget are required (fail-closed)."
      : undefined;
  let blockedMutations = 0;

  let lastClassifierCallTime = 0;
  let fatalAuthError: string | undefined;
  let budgetStopError: string | undefined;

  // 2. Batch Loop
  while (totalProcessed < maxTotal) {
    if (runOpts?.signal?.aborted) break;
    const budgetError = await runOpts?.checkBudget?.();
    if (budgetError) {
      budgetStopError = redactText(budgetError);
      publisher.warn("budget.exceeded", { error: budgetStopError });
      break;
    }

    const remainingQuota = maxTotal - totalProcessed;
    const currentBatchLimit = Math.min(batchSize, remainingQuota);

    batchesRun++;
    publisher.info("batch.started", {
      batchNumber: batchesRun,
      batchSize: currentBatchLimit,
      ...(pageToken ? { pageToken } : {}),
    });
    const listRes = await gmailClient.listMessages(
      { query, maxResults: currentBatchLimit, pageToken },
      runOpts?.signal,
    );

    const messages = listRes.messages ?? [];
    if (messages.length === 0) {
      // Reached the end of available messages matching query
      publisher.info("batch.completed", {
        batchNumber: batchesRun,
        scanned: 0,
        skipped: 0,
        processed: 0,
      });
      pageToken = undefined;
      break;
    }

    totalScanned += messages.length;
    const candidateIds = messages.map((m) => m.id);

    // 3. Deduplication Check against local store (< 0.1ms)
    const unprocessedIds = await store.filterUnprocessed(tenantId, candidateIds);
    const skippedInThisBatch = candidateIds.length - unprocessedIds.length;
    totalSkipped += skippedInThisBatch;

    // Advance pageToken (guarding against identical repeated page tokens)
    const previousPageToken = pageToken;
    pageToken = listRes.nextPageToken;
    if (pageToken && pageToken === previousPageToken) {
      pageToken = undefined;
    }

    // If all messages on this page were already processed, save checkpoint and advance
    if (unprocessedIds.length === 0) {
      await store.saveCheckpoint({
        tenantId,
        query,
        nextPageToken: pageToken,
        totalProcessed: accumulatedProcessed + totalProcessed,
        updatedAt: new Date().toISOString(),
      });
      publisher.debug("checkpoint.saved", {
        nextPageToken: pageToken,
        totalProcessed: accumulatedProcessed + totalProcessed,
      });

      opts?.onProgress?.({
        batchNumber: batchesRun,
        totalScanned,
        totalSkipped,
        totalProcessed,
        currentPageToken: pageToken,
      });
      publisher.info("batch.completed", {
        batchNumber: batchesRun,
        scanned: candidateIds.length,
        skipped: skippedInThisBatch,
        processed: 0,
        ...(pageToken ? { nextPageToken: pageToken } : {}),
      });

      if (!pageToken) break;
      continue;
    }

    // 4. Retrieve detail for unprocessed messages only
    const unprocessedSet = new Set(unprocessedIds);
    const unprocessedMessages = messages.filter((m) => unprocessedSet.has(m.id));

    const details: GmailMessageDetail[] = [];
    const detailErrors = new Map<string, string>();
    for (const msg of unprocessedMessages) {
      if (runOpts?.signal?.aborted) break;
      try {
        const detail = await gmailClient.getMessage(msg.id, { format: "full" }, runOpts?.signal);
        details.push(detail);
      } catch (err) {
        const errMsg = redactText(err instanceof Error ? err.message : String(err));
        publisher.warn("email.fetch_failed", {
          messageId: msg.id,
          error: errMsg,
        });
        if (err instanceof GmailError && err.fatal) {
          fatalAuthError = errMsg;
          break;
        }
        detailErrors.set(msg.id, `Unable to retrieve message content: ${errMsg}`);
        details.push({
          id: msg.id,
          threadId: msg.threadId,
          snippet: "(Unable to retrieve message content)",
          subject: "(Error retrieving message)",
        });
      }
    }
    if (fatalAuthError) break;

    // 5. Invoke model classification for the unprocessed batch with rate pacing & exponential backoff
    const threadsToClassify: ThreadInputForClassification[] = details.map((d) => ({
      id: d.id,
      snippet: d.snippet,
      subject: d.subject,
      from: d.from,
    }));

    // Rate pacing: if maxRpm is configured, space consecutive requests to respect the rate limit
    if (opts?.maxRpm && opts.maxRpm > 0 && lastClassifierCallTime > 0) {
      const minIntervalMs = Math.ceil(60_000 / opts.maxRpm);
      const elapsed = Date.now() - lastClassifierCallTime;
      if (elapsed < minIntervalMs) {
        const waitMs = minIntervalMs - elapsed;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }

    const maxRetries = opts?.maxRetries ?? 5;
    const baseRetryDelayMs = opts?.baseRetryDelayMs ?? 5000;
    let classRes: GmailClassificationResult | undefined;
    let attempt = 0;

    while (attempt <= maxRetries) {
      if (runOpts?.signal?.aborted) break;

      lastClassifierCallTime = Date.now();
      classRes = await classifier(threadsToClassify, {
        signal: runOpts?.signal,
        onEvent: runOpts?.onEvent,
        onAgentEvent: runOpts?.onAgentEvent,
        runId: `${runId}:batch-${batchesRun}`,
        parentRunId: runId,
        tenantId,
      });
      cumulativeUsage = addUsage(cumulativeUsage, classRes.usage);
      await runOpts?.onUsage?.(classRes.usage, { runId, tenantId });

      if (classRes.ok) {
        break;
      }

      if (attempt < maxRetries && isRetryableRateLimitError(classRes.error)) {
        attempt++;
        const jitter = Math.floor(Math.random() * 1000);
        const backoffMs = Math.min(baseRetryDelayMs * Math.pow(2, attempt - 1) + jitter, 60_000);
        const retryMsg = `[Rate Limit / 429] Temporary API rate limit or high demand encountered (${classRes.error}). Backing off for ${Math.round(backoffMs / 1000)}s before retry (attempt ${attempt}/${maxRetries})...`;
        publisher.warn("rate_limit.backoff", {
          attempt,
          maxRetries,
          backoffMs,
          error: classRes.error,
        });
        opts?.onStatusMessage?.(retryMsg);

        if (runOpts?.signal?.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }

      break;
    }

    if (!classRes || !classRes.ok) {
      const errorMsg = redactText(
        classRes?.error || "Model classification failed during cleanup batch",
      );
      if (store.recordRun) {
        await store.recordRun({
          runId,
          tenantId,
          command: "cleanupInbox",
          query,
          dryRun,
          allowArchiving: effectivePolicyOptions.allowArchiving ?? false,
          totalScanned,
          totalProcessed,
          totalSkipped,
          status: "failed",
          error: errorMsg,
          errorKind: isRetryableRateLimitError(classRes?.error) ? "rate_limit" : undefined,
          startedAt: new Date(startedAt).toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAt,
          parentRunId: runOpts?.parentRunId,
          totalTokens: cumulativeUsage.total_tokens,
        });
      }
      publisher.error("run.finished", {
        ok: false,
        dryRun,
        totalScanned,
        totalSkipped,
        totalProcessed,
        batchesRun,
        error: errorMsg,
      });
      return {
        ok: false,
        runId,
        tenantId,
        dryRun,
        query,
        totalScanned,
        totalSkipped,
        totalProcessed,
        batchesRun,
        nextPageToken: pageToken,
        records: allRecords,
        summary,
        durationMs: Date.now() - startedAt,
        usage: cumulativeUsage,
        checkpointSaved: false,
        error: errorMsg,
      };
    }

    const classMap = new Map<string, EmailClassification>();
    for (const c of classRes.classifications) {
      if (c.threadId) {
        classMap.set(c.threadId, c);
      }
    }

    const batchRecords: ProcessedEmailRecord[] = [];
    const triageRecords: TriageRecord[] = [];

    // 6. Evaluate Policy & Execute Labeling
    for (let i = 0; i < details.length; i++) {
      const detail = details[i]!;
      const classification = classMap.get(detail.id) ??
        classRes.classifications[i] ?? {
          category: "other",
          importance: "normal",
          urgency: "none",
          actionRequired: true,
          suggestedAction: "review",
          confidence: 0,
          reason: "Missing classification result for message",
        };

      const currentLabels = detail.labelIds ?? [];
      const policy = evaluateInboxPolicy(classification, effectivePolicyOptions, currentLabels);

      let appliedLabelIds: string[] | undefined;
      let removedLabelIds: string[] | undefined;
      let error: string | undefined = detailErrors.get(detail.id);

      const hasLabelsToApply = policy.labelsToApply.length > 0;
      const hasLabelsToRemove = policy.labelsToRemove.length > 0;

      if (!error && !dryRun && labelManager && (hasLabelsToApply || hasLabelsToRemove)) {
        const existingIds = new Set(detail.labelIds ?? []);

        const resolveIds = async (names: string[], autoCreate: boolean): Promise<string[]> => {
          const ids: string[] = [];
          for (const name of names) {
            const upper = name.toUpperCase();
            let id = labelManager.getLabelId(name);
            if (
              !id &&
              ["INBOX", "UNREAD", "STARRED", "IMPORTANT", "SPAM", "TRASH"].includes(upper)
            ) {
              id = upper;
            }
            if (!id && autoCreate) {
              const outcome = await mutationExecutor.run(
                {
                  id: `create-label-${detail.id}-${name}`,
                  type: "function",
                  function: { name: "create_label", arguments: JSON.stringify({ name }) },
                },
                { runId, signal: runOpts?.signal },
              );
              if (!outcome.ok) {
                throw new Error(outcome.error?.message ?? `Failed to create label "${name}"`);
              }
              await labelManager.loadLabels(runOpts?.signal, true);
              id = labelManager.getLabelId(name);
            }
            if (id) ids.push(id);
          }
          return ids;
        };

        try {
          if (mutationBlockReason) {
            error = mutationBlockReason;
            blockedMutations++;
          } else {
            const targetAddLabelIds = hasLabelsToApply
              ? (await resolveIds(policy.labelsToApply, true)).filter((id) => !existingIds.has(id))
              : [];

            const targetRemoveLabelIds = hasLabelsToRemove
              ? (await resolveIds(policy.labelsToRemove, false)).filter(
                  (id) => existingIds.has(id) || id === "INBOX",
                )
              : [];

            if (targetAddLabelIds.length > 0 || targetRemoveLabelIds.length > 0) {
              const outcome = await mutationExecutor.run(
                {
                  id: `apply-label-${detail.id}`,
                  type: "function",
                  function: {
                    name: "apply_label",
                    arguments: JSON.stringify({
                      messageId: detail.id,
                      addLabelIds: targetAddLabelIds,
                      removeLabelIds: targetRemoveLabelIds,
                    }),
                  },
                },
                { runId, signal: runOpts?.signal },
              );
              if (!outcome.ok) {
                error = redactText(outcome.error?.message ?? "Label application failed");
              } else {
                appliedLabelIds = targetAddLabelIds;
                removedLabelIds = targetRemoveLabelIds;
              }
            } else {
              appliedLabelIds = [];
              removedLabelIds = [];
            }
          }
        } catch (err) {
          error = redactText(err instanceof Error ? err.message : String(err));
          if (err instanceof GmailError && err.fatal) {
            fatalAuthError = error;
          }
        }
      }

      const rec: ProcessedEmailRecord = {
        messageId: detail.id,
        threadId: detail.threadId,
        subject: detail.subject,
        from: detail.from,
        date: detail.date,
        snippet: detail.snippet,
        classification,
        policy,
        appliedLabelIds,
        removedLabelIds,
        error,
      };

      batchRecords.push(rec);
      allRecords.push(rec);

      // Prepare local audit & dedup record
      triageRecords.push({
        tenantId,
        messageId: detail.id,
        threadId: detail.threadId,
        runId,
        subject: detail.subject,
        sender: detail.from,
        receivedAt: detail.date,
        category: classification.category,
        importance: classification.importance,
        urgency: classification.urgency,
        actionRequired: classification.actionRequired,
        suggestedAction: classification.suggestedAction,
        confidence: classification.confidence,
        labelsApplied: dryRun
          ? policy.labelsToApply
          : error
            ? []
            : hasLabelsToApply
              ? policy.labelsToApply
              : [],
        labelsRemoved: dryRun
          ? policy.labelsToRemove
          : error
            ? []
            : hasLabelsToRemove
              ? policy.labelsToRemove
              : [],
        retainedInInbox: policy.keepInInbox,
        status: error ? "failed" : dryRun ? "dry_run" : "applied",
        processedAt: new Date().toISOString(),
        error,
      });

      // Update summary counts
      const cat = classification.category;
      summary.byCategory[cat] = (summary.byCategory[cat] ?? 0) + 1;
      if (classification.actionRequired) summary.actionRequiredCount++;
      if (classification.importance === "high") summary.importantCount++;
      if (policy.labelsToApply.some((l) => l.includes("Review"))) summary.reviewCount++;
      if (policy.archiveCandidate) summary.archiveCandidateCount++;

      if (fatalAuthError) {
        break;
      }
    }

    // 7. Persist audit & dedup records in SQLite
    await store.recordBatch(triageRecords);
    totalProcessed += batchRecords.length;

    // 8. Update Checkpoint
    await store.saveCheckpoint({
      tenantId,
      query,
      nextPageToken: pageToken,
      totalProcessed: accumulatedProcessed + totalProcessed,
      updatedAt: new Date().toISOString(),
    });
    publisher.debug("checkpoint.saved", {
      nextPageToken: pageToken,
      totalProcessed: accumulatedProcessed + totalProcessed,
    });

    opts?.onProgress?.({
      batchNumber: batchesRun,
      totalScanned,
      totalSkipped,
      totalProcessed,
      currentPageToken: pageToken,
    });
    publisher.info("batch.completed", {
      batchNumber: batchesRun,
      scanned: messages.length,
      skipped: skippedInThisBatch,
      processed: batchRecords.length,
      ...(pageToken ? { nextPageToken: pageToken } : {}),
    });

    if (fatalAuthError) break;

    // Check stop condition
    if (!pageToken) break;

    if (opts?.delayBetweenBatchesMs && opts.delayBetweenBatchesMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, opts.delayBetweenBatchesMs));
    }
  }

  const mutationBlockedError =
    blockedMutations > 0
      ? `Mutating label actions were blocked for ${blockedMutations} message(s): explicit approval handler and mutation budget are required (fail-closed).`
      : undefined;
  const failureError = fatalAuthError ?? mutationBlockedError ?? budgetStopError;

  if (store.recordRun) {
    await store.recordRun({
      runId,
      tenantId,
      command: "cleanupInbox",
      query,
      dryRun,
      allowArchiving: effectivePolicyOptions.allowArchiving ?? false,
      totalScanned,
      totalProcessed,
      totalSkipped,
      status: failureError ? "failed" : "completed",
      error: failureError,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      parentRunId: runOpts?.parentRunId,
      totalTokens: cumulativeUsage.total_tokens,
    });
  }

  if (failureError) {
    publisher.error("run.finished", {
      ok: false,
      dryRun,
      totalScanned,
      totalSkipped,
      totalProcessed,
      batchesRun,
      error: failureError,
      usage: cumulativeUsage,
    });

    return {
      ok: false,
      runId,
      tenantId,
      dryRun,
      query,
      totalScanned,
      totalSkipped,
      totalProcessed,
      batchesRun,
      nextPageToken: pageToken,
      records: allRecords,
      summary,
      durationMs: Date.now() - startedAt,
      usage: cumulativeUsage,
      checkpointSaved: true,
      error: failureError,
    };
  }

  publisher.info("run.finished", {
    ok: true,
    dryRun,
    totalScanned,
    totalSkipped,
    totalProcessed,
    batchesRun,
    usage: cumulativeUsage,
  });

  return {
    ok: true,
    runId,
    tenantId,
    dryRun,
    query,
    totalScanned,
    totalSkipped,
    totalProcessed,
    batchesRun,
    nextPageToken: pageToken,
    records: allRecords,
    summary,
    durationMs: Date.now() - startedAt,
    usage: cumulativeUsage,
    checkpointSaved: true,
  };
}
