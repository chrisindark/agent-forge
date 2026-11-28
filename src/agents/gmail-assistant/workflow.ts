/**
 * Classification workflow and batch processing pipeline — Phase 5 & 6 of GMAIL_ASSISTANT_AGENT_ROADMAP.md.
 *
 * Coordinates bounded message retrieval, structured Ollama/Qwen classification,
 * deterministic policy evaluation, dry-run reporting, label application, and
 * stepwise lifecycle observability.
 */
import type { TokenUsage } from "../../core/types.js";
import { emptyUsage } from "../../core/types.js";
import type { GmailClient, GmailMessageDetail } from "../../tools/gmail/gmail-client.js";
import { evaluateInboxPolicy, type PolicyDecision, type PolicyOptions } from "./policy.js";
import { LabelManager } from "./label-manager.js";
import type { ThreadInputForClassification } from "./prompt.js";
import type { EmailClassification, GmailRunOptions } from "./types.js";
import type { GmailClassificationResult } from "./agent.js";

export interface GmailBatchOptions {
  /** Maximum number of messages to process in this batch (between 1 and 50, default 10). */
  batchSize?: number;
  /** Gmail search query filter (default: "is:unread"). */
  query?: string;
  /** Specific label IDs to filter by (e.g. ['UNREAD', 'INBOX']). */
  labelIds?: string[];
  /** Page token to resume from a previous pagination checkpoint. */
  pageToken?: string;
  /** When true (default), calculates proposed actions without altering the mailbox. */
  dryRun?: boolean;
  /** Policy configuration overrides. */
  policyOptions?: PolicyOptions;
}

export interface ProcessedEmailRecord {
  messageId: string;
  threadId: string;
  subject?: string;
  from?: string;
  date?: string;
  snippet?: string;
  classification: EmailClassification;
  policy: PolicyDecision;
  appliedLabelIds?: string[];
  removedLabelIds?: string[];
  error?: string;
}

export interface GmailBatchSummary {
  byCategory: Record<string, number>;
  actionRequiredCount: number;
  importantCount: number;
  reviewCount: number;
  archiveCandidateCount: number;
}

export interface GmailBatchReport {
  ok: boolean;
  dryRun: boolean;
  query: string;
  totalFetched: number;
  totalProcessed: number;
  nextPageToken?: string;
  records: ProcessedEmailRecord[];
  summary: GmailBatchSummary;
  durationMs: number;
  usage: TokenUsage;
  error?: string;
  rawContent?: string | null;
}

/** Stepwise progression event emitted at each phase of triage. */
export type GmailStep =
  | {
      phase: "fetch";
      query?: string;
      labelIds?: string[];
      totalFetched: number;
      messages: { id: string; threadId: string }[];
    }
  | {
      phase: "inspect";
      index: number;
      total: number;
      email: GmailMessageDetail;
    }
  | {
      phase: "llm_start";
      threads: ThreadInputForClassification[];
    }
  | {
      phase: "llm_complete";
      classifications: EmailClassification[];
      usage: TokenUsage;
    }
  | {
      phase: "policy";
      messageId: string;
      classification: EmailClassification;
      decision: PolicyDecision;
    }
  | {
      phase: "action";
      messageId: string;
      dryRun: boolean;
      appliedLabelIds?: string[];
      removedLabelIds?: string[];
      error?: string;
    }
  | {
      phase: "complete";
      report: GmailBatchReport;
    };

export interface GmailWorkflowRunOptions extends GmailRunOptions {
  onStep?: (step: GmailStep) => void;
}

/**
 * Executes the bounded classification workflow stepwise as an async generator.
 * Emits progress checkpoints at each discrete phase:
 *   1. fetch -> bounded search/listing of messages
 *   2. inspect -> per-message header & body retrieval (sorted descending by received date)
 *   3. llm_start -> structured prompt preparation for model
 *   4. llm_complete -> parsed classifications & token usage
 *   5. policy -> deterministic safety policy evaluations
 *   6. action -> label application (or dry-run record)
 *   7. complete -> final summary report
 */
export async function* runClassificationWorkflowStepwise(
  gmailClient: GmailClient,
  classifier: (
    threads: ThreadInputForClassification[],
    runOpts?: GmailRunOptions,
  ) => Promise<GmailClassificationResult>,
  opts?: GmailBatchOptions,
  runOpts?: GmailWorkflowRunOptions,
): AsyncGenerator<GmailStep, GmailBatchReport, void> {
  const startedAt = Date.now();
  const dryRun = opts?.dryRun ?? true;
  const query = opts?.query ?? (opts?.labelIds?.length ? undefined : "is:unread");
  const batchSize = Math.max(1, Math.min(opts?.batchSize ?? 10, 50));
  const pageToken = opts?.pageToken;
  const labelIds = opts?.labelIds;

  // 1. Fetch bounded batch of message summaries
  const listRes = await gmailClient.listMessages(
    { query, maxResults: batchSize, pageToken, labelIds },
    runOpts?.signal,
  );
  const messages = listRes.messages ?? [];

  yield {
    phase: "fetch",
    query,
    labelIds,
    totalFetched: messages.length,
    messages: messages.map((m) => ({ id: m.id, threadId: m.threadId })),
  };

  if (messages.length === 0) {
    const emptyReport: GmailBatchReport = {
      ok: true,
      dryRun,
      query: query ?? "",
      totalFetched: 0,
      totalProcessed: 0,
      nextPageToken: listRes.nextPageToken,
      records: [],
      summary: {
        byCategory: {},
        actionRequiredCount: 0,
        importantCount: 0,
        reviewCount: 0,
        archiveCandidateCount: 0,
      },
      durationMs: Date.now() - startedAt,
      usage: emptyUsage(),
    };
    yield { phase: "complete", report: emptyReport };
    return emptyReport;
  }

  // 2. Retrieve detail for each message
  const details: GmailMessageDetail[] = [];
  for (const msg of messages) {
    if (runOpts?.signal?.aborted) break;
    try {
      const detail = await gmailClient.getMessage(msg.id, { format: "full" }, runOpts?.signal);
      details.push(detail);
    } catch (err) {
      // If single message retrieval fails, provide fallback summary detail with error
      const errMsg = err instanceof Error ? err.message : String(err);
      details.push({
        id: msg.id,
        threadId: msg.threadId,
        snippet: `(Unable to retrieve message content: ${errMsg})`,
        subject: "(Error retrieving message)",
      });
    }
  }

  // Sort details in descending order of received date (internalDate timestamp or date header)
  details.sort((a, b) => {
    const timeA = a.internalDate ? Number(a.internalDate) : (a.date ? Date.parse(a.date) : 0);
    const timeB = b.internalDate ? Number(b.internalDate) : (b.date ? Date.parse(b.date) : 0);
    return timeB - timeA;
  });

  for (let i = 0; i < details.length; i++) {
    yield {
      phase: "inspect",
      index: i + 1,
      total: details.length,
      email: details[i]!,
    };
  }

  // 3. Prepare threads for structured classification
  const threadsToClassify: ThreadInputForClassification[] = details.map((d) => ({
    id: d.id,
    snippet: d.snippet,
    subject: d.subject,
    from: d.from,
  }));

  yield {
    phase: "llm_start",
    threads: threadsToClassify,
  };

  // 4. Request classifications from the model
  const classRes = await classifier(threadsToClassify, runOpts);
  if (!classRes.ok) {
    const errorReport: GmailBatchReport = {
      ok: false,
      dryRun,
      query: query ?? "",
      totalFetched: messages.length,
      totalProcessed: 0,
      nextPageToken: listRes.nextPageToken,
      records: [],
      summary: {
        byCategory: {},
        actionRequiredCount: 0,
        importantCount: 0,
        reviewCount: 0,
        archiveCandidateCount: 0,
      },
      durationMs: Date.now() - startedAt,
      usage: classRes.usage,
      error: classRes.error || "Model classification failed for batch",
      rawContent: classRes.rawContent,
    };
    yield { phase: "complete", report: errorReport };
    return errorReport;
  }

  yield {
    phase: "llm_complete",
    classifications: classRes.classifications,
    usage: classRes.usage,
  };

  // 5. Match classifications and apply deterministic policy (Phase 6 invariants)
  const classMap = new Map<string, EmailClassification>();
  for (const c of classRes.classifications) {
    if (c.threadId) {
      classMap.set(c.threadId, c);
    }
  }

  const records: ProcessedEmailRecord[] = [];

  for (let i = 0; i < details.length; i++) {
    const detail = details[i]!;
    const classification =
      classMap.get(detail.id) ??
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
    const policy = evaluateInboxPolicy(classification, opts?.policyOptions, currentLabels);

    const record: ProcessedEmailRecord = {
      messageId: detail.id,
      threadId: detail.threadId,
      subject: detail.subject,
      from: detail.from,
      date: detail.date,
      snippet: detail.snippet,
      classification,
      policy,
    };
    records.push(record);

    yield {
      phase: "policy",
      messageId: detail.id,
      classification,
      decision: policy,
    };
  }

  // 6. Execute label application if not in dry-run mode (Phase 6 delta application)
  if (!dryRun) {
    const labelManager = new LabelManager(gmailClient, opts?.policyOptions?.taxonomy);
    await labelManager.loadLabels(runOpts?.signal);

    for (let i = 0; i < records.length; i++) {
      const rec = records[i]!;
      const detail = details[i];
      if (runOpts?.signal?.aborted) break;

      const hasLabelsToApply = rec.policy.labelsToApply.length > 0;
      const hasLabelsToRemove = rec.policy.labelsToRemove.length > 0;
      if (!hasLabelsToApply && !hasLabelsToRemove) continue;

      const existingIds = new Set(detail?.labelIds ?? []);
      const targetAddLabelIds = hasLabelsToApply
        ? (await labelManager.resolveLabelIds(rec.policy.labelsToApply, true, runOpts?.signal)).filter(
            (id) => !existingIds.has(id),
          )
        : [];

      const targetRemoveLabelIds = hasLabelsToRemove
        ? (await labelManager.resolveLabelIds(rec.policy.labelsToRemove, false, runOpts?.signal)).filter(
            (id) => existingIds.has(id) || id === "INBOX",
          )
        : [];

      if (targetAddLabelIds.length > 0 || targetRemoveLabelIds.length > 0) {
        try {
          await gmailClient.modifyMessage(
            rec.messageId,
            {
              addLabelIds: targetAddLabelIds.length > 0 ? targetAddLabelIds : undefined,
              removeLabelIds: targetRemoveLabelIds.length > 0 ? targetRemoveLabelIds : undefined,
            },
            runOpts?.signal,
          );
          rec.appliedLabelIds = targetAddLabelIds;
          rec.removedLabelIds = targetRemoveLabelIds;
        } catch (err) {
          rec.error = err instanceof Error ? err.message : String(err);
        }
      }

      yield {
        phase: "action",
        messageId: rec.messageId,
        dryRun: false,
        appliedLabelIds: rec.appliedLabelIds,
        removedLabelIds: rec.removedLabelIds,
        error: rec.error,
      };
    }
  } else {
    for (const rec of records) {
      yield {
        phase: "action",
        messageId: rec.messageId,
        dryRun: true,
        appliedLabelIds: [],
        removedLabelIds: [],
      };
    }
  }

  // 7. Aggregate summary statistics
  const summary: GmailBatchSummary = {
    byCategory: {},
    actionRequiredCount: 0,
    importantCount: 0,
    reviewCount: 0,
    archiveCandidateCount: 0,
  };

  for (const r of records) {
    const cat = r.classification.category;
    summary.byCategory[cat] = (summary.byCategory[cat] ?? 0) + 1;
    if (r.classification.actionRequired) summary.actionRequiredCount++;
    if (r.classification.importance === "high") summary.importantCount++;
    if (r.policy.labelsToApply.some((l) => l.includes("Review"))) summary.reviewCount++;
    if (r.policy.archiveCandidate) summary.archiveCandidateCount++;
  }

  const report: GmailBatchReport = {
    ok: true,
    dryRun,
    query: query ?? "",
    totalFetched: messages.length,
    totalProcessed: records.length,
    nextPageToken: listRes.nextPageToken,
    records,
    summary,
    durationMs: Date.now() - startedAt,
    usage: classRes.usage,
  };

  yield { phase: "complete", report };
  return report;
}

/**
 * Runs a bounded batch classification workflow against Gmail.
 */
export async function runClassificationWorkflow(
  gmailClient: GmailClient,
  classifier: (
    threads: ThreadInputForClassification[],
    runOpts?: GmailRunOptions,
  ) => Promise<GmailClassificationResult>,
  opts?: GmailBatchOptions,
  runOpts?: GmailWorkflowRunOptions,
): Promise<GmailBatchReport> {
  const iterator = runClassificationWorkflowStepwise(gmailClient, classifier, opts, runOpts);
  let finalReport: GmailBatchReport | undefined;

  for await (const step of iterator) {
    runOpts?.onStep?.(step);
    if (step.phase === "complete") {
      finalReport = step.report;
    }
  }

  if (!finalReport) {
    throw new Error("Workflow failed to produce a final report");
  }

  return finalReport;
}
