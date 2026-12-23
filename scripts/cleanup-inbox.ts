#!/usr/bin/env node
/**
 * scripts/cleanup-inbox.ts
 *
 * Command-line runner for Gmail Assistant Phase 7:
 * Historical Inbox Cleanup & SQLite Tracking.
 *
 * Designed for safely triaging large mailboxes (8K–40K messages):
 * - Deduplicates against local SQLite database (< 0.1ms) before fetching email bodies or calling LLMs.
 * - Resumes from pagination checkpoints across runs.
 * - Enforces Phase 6 non-destructive safety policy (zero deletes, zero unread removal).
 * - Defaults to dry-run mode (preview proposed actions without altering Gmail).
 *
 * Machine mode (`--json`) is a stable subprocess contract:
 * - stdout carries exactly ONE final JSON result (the CleanupRunReport).
 * - stderr carries NDJSON AgentEvent lines (--events=stderr, default with --json).
 *
 * Usage:
 *   npx tsx scripts/cleanup-inbox.ts [options]
 *
 * Options:
 *   --account=<id|email> Gmail account ID or email address (defaults to active account)
 *   --tenant=<id>        Alias for --account=<id>
 *   --batch=<n>          Batch size per page (1-50, default: 20)
 *   --limit=<n>          Maximum total emails to process in this run (default: 100)
 *   --query=<string>     Gmail search filter (default: "label:INBOX")
 *   --apply              Execute actions (create/apply labels). Default is dry-run.
 *   --dry-run            Preview proposed actions only (default).
 *   --resume             Resume from saved checkpoint (default: true).
 *   --no-resume          Start from beginning, ignoring saved checkpoint.
 *   --token=<string>     Explicit starting pageToken (overrides checkpoint).
 *   --delay=<ms>         Delay between batches in ms to avoid rate limits (default: 300).
 *   --rpm=<n>            Requests per minute pacing limit (e.g. 12 or 15 for Gemini free tier).
 *   --retries=<n>        Maximum retries on rate limits / 429 / 503 (default: 5).
 *   --run-id=<string>    Explicit correlation run id (default: auto-generated).
 *   --events-retention-days=<n>
 *                        Prune persisted run_events older than n days after
 *                        the run (default: 0 = keep history forever).
 *   --json               Machine mode: one final JSON object on stdout.
 *   --events=<mode>      Comma-separated AgentEvent sinks: "sqlite" (persist
 *                        to the tenant DB's run_events table) and/or "stderr"
 *                        (NDJSON). "off" disables all sinks. Defaults to
 *                        "sqlite,stderr" with --json, "sqlite" otherwise.
 *   --help, -h           Show this help message.
 */

import "dotenv/config";
import { resolve } from "node:path";
import { loadConfig } from "../src/core/config.js";
import { createGmailAssistantAgent } from "../src/agents/gmail-assistant/agent.js";
import {
  createStoreEventSink,
  SqliteTriageStore,
} from "../src/agents/gmail-assistant/storage/sqlite-store.js";
import {
  GmailAccountStore,
  resolveAndVerifyGmailAccount,
} from "../src/tools/gmail/account-store.js";
import {
  EventPublisher,
  stderrNdjsonSink,
  type AgentEvent,
  type AgentEventSink,
} from "../src/core/tracing/events.js";
import { RunTracer } from "../src/core/tracing/run-tracer.js";
import type { CleanupRunReport } from "../src/agents/gmail-assistant/cleanup-runner.js";

type EventsSink = "sqlite" | "stderr";

interface CliOptions {
  tenantId?: string;
  batchSize: number;
  maxTotalMessages: number;
  query: string;
  dryRun: boolean;
  resume: boolean;
  pageToken?: string;
  delayMs: number;
  rpm?: number;
  retries?: number;
  archive: boolean;
  markRead: boolean;
  runId?: string;
  /** Retention for persisted run_events (days). 0 = keep forever. */
  eventsRetentionDays: number;
  json: boolean;
  events: EventsSink[];
  eventsExplicit: boolean;
  help: boolean;
}

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    batchSize: 20,
    maxTotalMessages: 100,
    query: "label:INBOX",
    dryRun: true,
    resume: true,
    delayMs: 300,
    archive: false,
    markRead: false,
    eventsRetentionDays: 0,
    json: false,
    events: [],
    eventsExplicit: false,
    help: false,
  };

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--apply") {
      options.dryRun = false;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--archive") {
      options.archive = true;
    } else if (arg === "--no-archive") {
      options.archive = false;
    } else if (arg === "--mark-read") {
      options.markRead = true;
    } else if (arg === "--no-mark-read") {
      options.markRead = false;
    } else if (arg === "--resume") {
      options.resume = true;
    } else if (arg === "--no-resume") {
      options.resume = false;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg.startsWith("--events=")) {
      const val = arg.slice("--events=".length).trim().toLowerCase();
      if (val === "off") {
        options.events = [];
      } else {
        const sinks: EventsSink[] = [];
        for (const token of val
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)) {
          if (token !== "sqlite" && token !== "stderr") {
            throw new Error(
              `Unsupported --events value "${token}". Supported: sqlite, stderr, off.`,
            );
          }
          if (!sinks.includes(token)) sinks.push(token);
        }
        options.events = sinks;
      }
      options.eventsExplicit = true;
    } else if (arg.startsWith("--account=")) {
      options.tenantId = arg.slice("--account=".length).trim() || undefined;
    } else if (arg.startsWith("--tenant=")) {
      options.tenantId = arg.slice("--tenant=".length).trim() || undefined;
    } else if (arg.startsWith("--batch=")) {
      const val = parseInt(arg.slice("--batch=".length), 10);
      if (!isNaN(val) && val > 0) options.batchSize = Math.min(50, Math.max(1, val));
    } else if (arg.startsWith("--limit=")) {
      const val = parseInt(arg.slice("--limit=".length), 10);
      if (!isNaN(val) && val > 0) options.maxTotalMessages = val;
    } else if (arg.startsWith("--query=")) {
      options.query = arg.slice("--query=".length).trim();
    } else if (arg.startsWith("--token=")) {
      options.pageToken = arg.slice("--token=".length).trim();
    } else if (arg.startsWith("--delay=")) {
      const val = parseInt(arg.slice("--delay=".length), 10);
      if (!isNaN(val) && val >= 0) options.delayMs = val;
    } else if (arg.startsWith("--rpm=")) {
      const val = parseInt(arg.slice("--rpm=".length), 10);
      if (!isNaN(val) && val > 0) options.rpm = val;
    } else if (arg.startsWith("--retries=")) {
      const val = parseInt(arg.slice("--retries=".length), 10);
      if (!isNaN(val) && val >= 0) options.retries = val;
    } else if (arg.startsWith("--run-id=")) {
      options.runId = arg.slice("--run-id=".length).trim() || undefined;
    } else if (arg.startsWith("--events-retention-days=")) {
      const val = parseInt(arg.slice("--events-retention-days=".length), 10);
      if (isNaN(val) || val < 0) {
        throw new Error("Invalid --events-retention-days value; expected a non-negative integer.");
      }
      options.eventsRetentionDays = val;
    }
  }

  // Every run is persisted to the tenant DB by default (SQLite source of
  // truth for Studio); machine mode additionally streams NDJSON on stderr.
  if (!options.eventsExplicit) {
    options.events = options.json ? ["sqlite", "stderr"] : ["sqlite"];
  }

  return options;
}

function printHelp(): void {
  console.log(`
Gmail Assistant — Historical Inbox Cleanup & SQLite Tracking (Phase 7)

Usage:
  npx tsx scripts/cleanup-inbox.ts [options]
  npm run cleanup:inbox -- [options]

Options:
  --account=<id|email>
                     Gmail account ID or email address (defaults to active account)
  --tenant=<id>      Alias for --account=<id>
  --batch=<n>        Batch size per page (1 to 50, default: 20)
  --limit=<n>        Maximum total emails to process in this run (default: 100)
  --query=<string>   Gmail search query (default: "label:INBOX")
  --apply            Execute labeling in Gmail (default is --dry-run)
  --dry-run          Preview proposed actions without modifying Gmail (default)
  --archive          Allow removing INBOX label for verified safe archive candidates (default: false)
  --mark-read        Allow removing UNREAD label for verified safe non-actionable emails (default: false)
  --resume           Resume from saved checkpoint (default: true)
  --no-resume        Ignore saved checkpoint and start from first page
  --token=<token>    Explicit starting pageToken (overrides saved checkpoint)
  --delay=<ms>       Delay between batches in milliseconds (default: 300)
  --rpm=<n>          Requests-per-minute pacing limit (e.g. 12 or 15 for Gemini API)
  --retries=<n>      Maximum retries on rate limits or transient errors (default: 5)
  --run-id=<id>      Explicit correlation run id (default: auto-generated)
  --events-retention-days=<n>
                     Prune persisted run_events older than n days after the
                     run (default: 0 = keep history forever)
  --json             Machine mode: stdout carries exactly one final JSON result
  --events=<mode>    Comma-separated AgentEvent sinks: "sqlite" (persist to the
                     tenant DB run_events table), "stderr" (NDJSON lines), or
                     "off" (default: "sqlite,stderr" with --json, "sqlite"
                     otherwise)
  --help, -h         Show this help message

Machine mode (--json):
  stdout: one final JSON CleanupRunReport (the only stdout output)
  stderr: one NDJSON AgentEvent per line (run.started, batch.started,
          llm.call, rate_limit.backoff, batch.completed, run.finished, ...)
  sqlite: every AgentEvent is persisted to data/tenants/<tenantId>/triage.db
          (run_events table) for Studio history and debugging

Safety & Invariants:
  - Non-destructive: Zero deletes, zero sends/forwards, zero unread-status clearing.
  - Local Deduplication: SQLite tracks processed message IDs (< 0.1ms check), preventing
    duplicate LLM inference or duplicate API calls.
  - Resumable: Checkpoints are saved per (tenantId, query) after every batch.
  - Multi-tenant: Stored at data/tenants/<tenantId>/triage.db in WAL mode.

Examples:
  # Test with 10 emails in dry-run mode:
  npx tsx scripts/cleanup-inbox.ts --batch=10 --limit=10 --dry-run

  # Process up to 200 emails and apply labels:
  npx tsx scripts/cleanup-inbox.ts --batch=25 --limit=200 --apply

  # Machine-readable run for subprocess/tooling use:
  npx tsx scripts/cleanup-inbox.ts --batch=10 --limit=10 --json

  # Target specific unread newsletters:
  npx tsx scripts/cleanup-inbox.ts --query="label:INBOX newer_than:60d"
`);
}

async function run(opts: CliOptions): Promise<void> {
  const config = loadConfig();

  const emitFatal = (message: string): void => {
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      console.error(`\n❌ Error: ${message}`);
    }
    process.exitCode = 1;
  };

  const dataDir = resolve(process.cwd(), "data");
  const accountStore = new GmailAccountStore({ baseDir: dataDir });
  const { creds, client } = await resolveAndVerifyGmailAccount({
    accountStore,
    requestedAccount: opts.tenantId,
    timeoutMs: config.TOOL_TIMEOUT_MS,
  });
  const tenantId = creds.accountId;

  // Validate Gmail authentication credentials
  if (!creds.configured) {
    emitFatal(
      `Gmail credentials are not configured for account "${tenantId}". ` +
        `Run "npm run auth:gmail -- --account=${tenantId}" or authorize it in Studio.`,
    );
    return;
  }

  const dbPath = resolve(process.cwd(), `data/${tenantId}/triage.db`);
  const runId = opts.runId ?? `cleanup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const store = new SqliteTriageStore({
    baseDir: dataDir,
  });
  await store.init();

  const agent = createGmailAssistantAgent({ config, gmailClient: client });

  // Event sinks are shared by the run's AgentEvent stream and (in machine
  // mode) by tracer write failures, so --json stderr stays valid NDJSON.
  const eventSinks: AgentEventSink[] = [];
  if (opts.events.includes("sqlite")) eventSinks.push(createStoreEventSink(store));
  if (opts.events.includes("stderr")) eventSinks.push(stderrNdjsonSink());

  const tracerErrorPublisher = new EventPublisher({
    runId,
    source: "core",
    agent: "run-tracer",
    tenantId,
    sinks: eventSinks,
  });
  const tracer = new RunTracer({
    onWriteError: opts.json
      ? (err) => {
          tracerErrorPublisher.warn("tracer.write_failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      : undefined,
  });
  const traceSink = tracer.createSink(runId);

  // Retention (opt-in): prune persisted events older than the window.
  if (opts.eventsRetentionDays > 0) {
    const cutoff = new Date(Date.now() - opts.eventsRetentionDays * 86_400_000).toISOString();
    const pruned = await store.pruneEvents(tenantId, cutoff);
    if (pruned > 0) {
      new EventPublisher({
        runId,
        source: "gmail",
        agent: "gmail-assistant",
        tenantId,
        sinks: eventSinks,
      }).info("events.pruned", {
        pruned,
        olderThanIso: cutoff,
        retentionDays: opts.eventsRetentionDays,
      });
    }
  }

  const effectiveRpm = opts.rpm ?? (config.AGENT_PROVIDER === "gemini" ? 12 : undefined);

  if (!opts.json) {
    const accountDisplay = creds.emailAddress
      ? `${creds.emailAddress} (id: ${tenantId})`
      : tenantId;
    console.log(
      "\n================================================================================",
    );
    console.log("            GMAIL ASSISTANT — INBOX CLEANUP & TRIAGE RUNNER                     ");
    console.log("================================================================================");
    console.log(`Account:     ${accountDisplay}`);
    console.log(`SQLite DB:   ${dbPath}`);
    console.log(`Run ID:      ${runId}`);
    console.log(`Query:       "${opts.query}"`);
    console.log(`Batch Size:  ${opts.batchSize} messages/page`);
    console.log(`Limit:       ${opts.maxTotalMessages} messages max`);
    console.log(
      `Mode:        ${opts.dryRun ? "DRY-RUN (Safe preview, no changes to mailbox)" : "APPLY (Applying labels to Gmail)"}`,
    );
    console.log(
      `Checkpoint:  ${opts.resume ? "Resuming from stored checkpoint if present" : "Starting fresh (checkpoint disabled)"}`,
    );
    if (opts.pageToken) {
      console.log(`Start Token: ${opts.pageToken}`);
    }
    console.log(
      "--------------------------------------------------------------------------------\n",
    );

    // Inspect existing checkpoint
    const existingCp = await store.getCheckpoint(tenantId, opts.query);
    if (existingCp && opts.resume && !opts.pageToken) {
      console.log(
        `[Checkpoint] Resuming from pageToken: "${existingCp.nextPageToken || existingCp.pageToken}" (previously processed: ${existingCp.totalProcessed})`,
      );
    } else if (!existingCp && opts.resume) {
      console.log("[Checkpoint] No prior checkpoint found for this query; starting from page 1.");
    }

    if (effectiveRpm) {
      console.log(
        `[Rate Limiter] Pacing requests at max ${effectiveRpm} RPM for ${config.AGENT_PROVIDER} provider.`,
      );
    }

    console.log("\nStarting triage run...\n");
  }

  let report: CleanupRunReport;
  try {
    report = await agent.cleanupInbox(
      {
        tenantId,
        store,
        runId,
        batchSize: opts.batchSize,
        maxTotalMessages: opts.maxTotalMessages,
        query: opts.query,
        dryRun: opts.dryRun,
        allowArchiving: opts.archive,
        allowMarkAsRead: opts.markRead,
        resumeFromCheckpoint: opts.resume,
        pageToken: opts.pageToken,
        delayBetweenBatchesMs: opts.delayMs,
        maxRpm: effectiveRpm,
        maxRetries: opts.retries,
        // Local operator CLI: explicit --apply means the human approved this run.
        // Non-dry-run requires bounded mutation budget; dry-run remains read-only.
        approvalHandler: opts.dryRun ? undefined : async () => true,
        mutationBudget: opts.dryRun ? 0 : Math.max(1, opts.maxTotalMessages * 5),
        onProgress: opts.json
          ? undefined
          : (p) => {
              const tokenPreview = p.currentPageToken
                ? `next: ${p.currentPageToken.slice(0, 16)}...`
                : "end of query";
              console.log(
                `[Batch ${p.batchNumber}] Scanned: ${p.totalScanned.toString().padStart(3)} | ` +
                  `Deduplicated/Skipped: ${p.totalSkipped.toString().padStart(3)} | ` +
                  `Processed: ${p.totalProcessed.toString().padStart(3)} | ${tokenPreview}`,
              );
            },
        onStatusMessage: opts.json
          ? undefined
          : (msg) => {
              console.warn(`  ⚠️  ${msg}`);
            },
      },
      {
        onEvent: (event) => {
          traceSink(event);
          if (!opts.json && event.type === "llm_call") {
            console.log(
              `  ↳ [LLM] Classification step ${event.step} (${event.model}) - ` +
                `${event.latencyMs}ms, ${event.usage.total_tokens} tokens`,
            );
          }
        },
        ...(eventSinks.length > 0
          ? {
              onAgentEvent: (event: AgentEvent) => {
                for (const sink of eventSinks) sink(event);
              },
            }
          : {}),
      },
    );
  } catch (err) {
    await store.close();
    emitFatal(err instanceof Error ? err.message : String(err));
    return;
  }

  await store.close();

  // Machine contract: stdout carries exactly one final JSON response.
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  console.log("\n================================================================================");
  console.log("                           CLEANUP RUN REPORT                                   ");
  console.log("================================================================================");
  console.log(`Success:           ${report.ok ? "YES" : "NO"}`);
  console.log(`Run ID:            ${report.runId}`);
  if (report.error) {
    console.log(`Error:             ${report.error}`);
  }
  console.log(`Duration:          ${(report.durationMs / 1000).toFixed(2)}s`);
  console.log(`Batches Executed:  ${report.batchesRun}`);
  console.log(`Total Scanned:     ${report.totalScanned}`);
  console.log(
    `Deduplicated:      ${report.totalSkipped} (already recorded in SQLite, LLM skipped)`,
  );
  console.log(`Total Processed:   ${report.totalProcessed}`);
  console.log(
    `Tokens Consumed:   ${report.usage.total_tokens} (prompt: ${report.usage.prompt_tokens}, completion: ${report.usage.completion_tokens})`,
  );
  console.log(
    `Next Checkpoint:   ${report.nextPageToken ? report.nextPageToken : "(Mailbox scan complete / no more pages)"}`,
  );
  if (!opts.dryRun && report.totalProcessed > 0) {
    console.log(
      `Rollback Command:  npm run rollback -- --run=${report.runId} --tenant=${opts.tenantId}`,
    );
  }

  console.log("\n--- Category Breakdown ---");
  const categories = Object.entries(report.summary.byCategory);
  if (categories.length === 0) {
    console.log("  (None processed)");
  } else {
    for (const [cat, count] of categories) {
      console.log(`  - ${cat.padEnd(16)}: ${count}`);
    }
  }

  console.log("\n--- Policy & Triage Distribution ---");
  console.log(`  - Action Required:   ${report.summary.actionRequiredCount}`);
  console.log(`  - High Importance:   ${report.summary.importantCount}`);
  console.log(`  - Needs Review:      ${report.summary.reviewCount}`);
  console.log(`  - Archive Candidates: ${report.summary.archiveCandidateCount}`);

  if (report.records.length > 0) {
    console.log("\n--- Sample Processed Records ---");
    const previewCount = Math.min(report.records.length, 5);
    for (let i = 0; i < previewCount; i++) {
      const rec = report.records[i];
      if (!rec) continue;
      console.log(
        `[${i + 1}] MESSAGE ID: ${rec.messageId} | From: ${rec.from?.slice(0, 30)} | ` +
          `Subject: "${rec.subject?.slice(0, 35)}"`,
      );
      console.log(
        `    Category: ${rec.classification.category} (${(rec.classification.confidence * 100).toFixed(0)}%) | ` +
          `Priority: ${rec.classification.importance}/${rec.classification.urgency} | ` +
          `Inbox: ${rec.policy.keepInInbox ? "KEEP IN INBOX" : "ARCHIVE CANDIDATE"}`,
      );
      console.log(
        `    Proposed Labels: ${rec.policy.labelsToApply.join(", ") || "(none)"}${
          rec.appliedLabelIds && rec.appliedLabelIds.length > 0
            ? ` (Applied IDs: ${rec.appliedLabelIds.join(", ")})`
            : ""
        }`,
      );
      if (rec.policy.reasons && rec.policy.reasons.length > 0) {
        console.log(`    Policy Reasons:  ${rec.policy.reasons.join("; ")}`);
      }
    }
    if (report.records.length > previewCount) {
      console.log(
        `    ... and ${report.records.length - previewCount} more email records stored in SQLite.`,
      );
    }
  }

  console.log("\n================================================================================");
  if (report.dryRun) {
    console.log("💡 This was a DRY-RUN. No changes were made to your Gmail inbox.");
    console.log("   To apply labels, re-run with: --apply");
  } else {
    console.log("✅ Changes applied to Gmail mailbox according to Phase 6 policy.");
  }
  if (report.nextPageToken) {
    console.log("💡 To continue processing the next batch, simply run the script again:");
    console.log(
      `   npx tsx scripts/cleanup-inbox.ts --account=${tenantId} ${opts.dryRun ? "--dry-run" : "--apply"}`,
    );
  }
  console.log("================================================================================\n");
}

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`\n❌ ${err instanceof Error ? err.message : String(err)}\n`);
    printHelp();
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    printHelp();
    return;
  }

  try {
    await run(opts);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      console.error("\n[Fatal Error during cleanup run]:", err);
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("\n[Fatal Error during cleanup run]:", err);
  process.exitCode = 1;
});
