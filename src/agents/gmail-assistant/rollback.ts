/**
 * Deterministic rollback engine for Gmail Assistant triage actions.
 * Reverts labels added, restores removed INBOX labels, and updates SQLite audit records.
 */
import type { GmailClient } from "../../tools/gmail/gmail-client.js";
import type { ToolApprovalHandler } from "../../core/types.js";
import { ToolExecutor } from "../../core/tools/executor.js";
import { ToolRegistry } from "../../core/tools/registry.js";
import { createApplyLabelTool } from "../../tools/gmail/index.js";
import { LabelManager } from "./label-manager.js";
import type { RollbackItemResult, RollbackRunResult, TriageStore } from "./storage/types.js";

export interface RollbackOptions {
  signal?: AbortSignal;
  /** Required approval gate for rollback mutations; omit to fail closed. */
  approvalHandler?: ToolApprovalHandler;
}

/**
 * Rolls back actions applied to a single email message.
 * Removes applied taxonomy labels and restores the INBOX label if it was removed.
 */
export async function rollbackEmail(
  gmailClient: GmailClient,
  store: TriageStore,
  tenantId: string,
  messageId: string,
  opts?: RollbackOptions,
): Promise<RollbackItemResult> {
  const record = await store.getRecord(tenantId, messageId);
  if (!record) {
    return {
      messageId,
      labelsRestored: [],
      labelsRemoved: [],
      success: false,
      error: `Record for message ${messageId} not found in tenant ${tenantId}`,
    };
  }

  if (record.status !== "applied") {
    return {
      messageId,
      labelsRestored: [],
      labelsRemoved: [],
      success: false,
      error: `Cannot rollback message ${messageId} with status '${record.status}'. Only 'applied' messages can be rolled back.`,
    };
  }

  const labelManager = new LabelManager(gmailClient);
  await labelManager.loadLabels(opts?.signal);

  // 1. Resolve applied labels to label IDs so they can be removed
  const labelsToRemove: string[] = [];
  if (record.labelsApplied && record.labelsApplied.length > 0) {
    const resolvedIds = await labelManager.resolveLabelIds(
      record.labelsApplied,
      false,
      opts?.signal,
    );
    labelsToRemove.push(...resolvedIds);
  }

  // 2. Restore INBOX if it was removed or if email was archived
  const labelsToRestore: string[] = [];
  const removedSet = new Set((record.labelsRemoved ?? []).map((l) => l.toUpperCase()));
  if (removedSet.has("INBOX") || !record.retainedInInbox) {
    labelsToRestore.push("INBOX");
  }

  try {
    if (labelsToRemove.length > 0 || labelsToRestore.length > 0) {
      const registry = new ToolRegistry().register(createApplyLabelTool(gmailClient));
      const executor = new ToolExecutor(registry, {
        defaultTimeoutMs: 10_000,
        mutationBudget: 1,
        // Rollback is an undo mutation and is still gated: the explicit
        // operator surfaces (CLI/Studio) supply an approval handler.
        approvalHandler: opts?.approvalHandler,
      });
      const outcome = await executor.run(
        {
          id: `rollback-${tenantId}-${messageId}`,
          type: "function",
          function: {
            name: "apply_label",
            arguments: JSON.stringify({
              messageId,
              addLabelIds: labelsToRestore,
              removeLabelIds: labelsToRemove,
            }),
          },
        },
        { runId: `rollback-${messageId}`, signal: opts?.signal },
      );
      if (!outcome.ok) {
        throw new Error(outcome.error?.message ?? "Rollback label mutation failed");
      }
    }

    // Update record status in SQLite
    if (store.updateRecordStatus) {
      await store.updateRecordStatus(tenantId, messageId, "rolled_back");
    }

    return {
      messageId,
      labelsRestored: labelsToRestore,
      labelsRemoved: labelsToRemove,
      success: true,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    // Keep the record rollback-eligible after a failed attempt so the
    // operator can retry once the transient failure/approval issue is fixed.
    if (store.updateRecordStatus) {
      await store.updateRecordStatus(tenantId, messageId, "applied", errMsg);
    }
    return {
      messageId,
      labelsRestored: [],
      labelsRemoved: [],
      success: false,
      error: errMsg,
    };
  }
}

/**
 * Rolls back all applied messages from a specific triage run.
 */
export async function rollbackRun(
  gmailClient: GmailClient,
  store: TriageStore,
  tenantId: string,
  runId: string,
  opts?: RollbackOptions,
): Promise<RollbackRunResult> {
  let records = store.getRecordsByRun ? await store.getRecordsByRun(tenantId, runId) : [];

  // Fallback to listRecords if getRecordsByRun not available
  if (records.length === 0 && store.listRecords) {
    const all = await store.listRecords(tenantId, { runId, limit: 1000 });
    records = all.filter((r) => r.runId === runId);
  }

  const appliedRecords = records.filter((r) => r.status === "applied");
  const items: RollbackItemResult[] = [];
  let totalRolledBack = 0;
  let totalFailed = 0;

  for (const rec of appliedRecords) {
    if (opts?.signal?.aborted) break;
    const res = await rollbackEmail(gmailClient, store, tenantId, rec.messageId, opts);
    items.push(res);
    if (res.success) {
      totalRolledBack++;
    } else {
      totalFailed++;
    }
  }

  // Update run record in SQLite only when every applied message rolled back.
  if (store.getRun && store.recordRun && totalFailed === 0 && appliedRecords.length > 0) {
    const run = await store.getRun(tenantId, runId);
    if (run) {
      run.status = "rolled_back";
      await store.recordRun(run);
    }
  }

  return {
    runId,
    tenantId,
    totalAttempted: appliedRecords.length,
    totalRolledBack,
    totalFailed,
    items,
  };
}
