#!/usr/bin/env node
/**
 * scripts/daemon.ts
 *
 * Command-line runner for Gmail Assistant Phase 8B:
 * Continuous / Cron Polling Service Daemon.
 *
 * Runs unattended inbox triage in headless environments (launchd, systemd, Docker, or CLI):
 * - Interval polling (default 5m) or five-field cron scheduling, with exponential error backoff.
 * - Single-instance file lock per tenant to prevent concurrent triage conflicts.
 * - Graceful SIGINT/SIGTERM shutdown, waiting for active batch to checkpoint safely.
 * - Supports --once for invocation via system cron or external orchestrators.
 *
 * Usage:
 *   npx tsx scripts/daemon.ts [options]
 *   npm run daemon -- [options]
 *
 * Options:
 *   --account=<id|email> Gmail account ID or email address (defaults to active account)
 *   --tenant=<id>        Alias for --account=<id>
 *   --interval=<sec>     Interval between polling cycles in seconds (default: 300 = 5m)
 *   --schedule=<expr>    Five-field cron schedule in local time instead of --interval
 *   --batch=<n>          Batch size per page (1 to 50, default: 20)
 *   --limit=<n>          Maximum total emails to process per cycle (default: 50)
 *   --query=<string>     Gmail search query filter (default: "label:INBOX")
 *   --apply              Execute actions in Gmail (default is --dry-run)
 *   --dry-run            Preview proposed actions only (default)
 *   --archive            Allow removing INBOX label for verified archive candidates (default: false)
 *   --mark-read          Allow removing UNREAD label for verified safe non-actionable emails (default: false)
 *   --once               Run a single cycle and exit (ideal for cron jobs)
 *   --delay=<ms>         Delay between batches in ms (default: 300)
 *   --rpm=<n>            Requests per minute pacing limit (e.g. 15 for Gemini API)
 *   --events=<mode>      Comma-separated AgentEvent sinks: "sqlite", "stderr", or "off"
 *   --help, -h           Show this help message
 */

import "dotenv/config";
import { resolve } from "node:path";
import { loadConfig } from "../src/core/config.js";
import { createGmailAssistantAgent } from "../src/agents/gmail-assistant/agent.js";
import {
  SqliteTriageStore,
  createStoreEventSink,
} from "../src/agents/gmail-assistant/storage/sqlite-store.js";
import { stderrNdjsonSink, type AgentEventSink } from "../src/core/tracing/events.js";
import {
  GmailAccountStore,
  resolveAndVerifyGmailAccount,
} from "../src/tools/gmail/account-store.js";
import { DaemonRunner, type DaemonStatus } from "../src/agents/gmail-assistant/daemon.js";
import { parseDaemonArgs } from "../src/agents/gmail-assistant/daemon-args.js";

function printHelp(): void {
  console.log(`
Gmail Assistant — Continuous / Cron Polling Service Daemon (Phase 8B)

Usage:
  npx tsx scripts/daemon.ts [options]
  npm run daemon -- [options]

Options:
  --account=<id|email>
                     Gmail account ID or email address (defaults to active account)
  --tenant=<id>      Alias for --account=<id>
  --interval=<sec>   Interval between polling cycles in seconds (default: 300 = 5m)
  --schedule=<expr>  Five-field cron schedule in local time instead of --interval
                     (e.g. "0 8 * * 1-5" for 08:00 on weekdays)
  --batch=<n>        Batch size per page (1 to 50, default: 20)
  --limit=<n>        Maximum total emails to process per cycle (default: 50)
  --query=<string>   Gmail search query filter (default: "label:INBOX")
  --apply            Execute labeling and actions in Gmail (default is --dry-run)
  --dry-run          Preview proposed actions without modifying Gmail (default)
  --archive          Allow removing INBOX label for verified safe archive candidates (default: false)
  --mark-read        Allow removing UNREAD label for verified safe non-actionable emails (default: false)
  --once             Run a single cycle and exit (ideal for cron jobs)
  --delay=<ms>       Delay between batches in ms (default: 300)
  --rpm=<n>          Requests-per-minute pacing limit (e.g. 15 for Gemini API)
  --events=<mode>    Comma-separated AgentEvent sinks: "sqlite", "stderr", or "off" (default: "sqlite")
  --help, -h         Show this help message
`);
}

async function main(): Promise<void> {
  const opts = parseDaemonArgs(process.argv.slice(2));

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const config = loadConfig();
  const dataDir = resolve(process.cwd(), "data");
  const accountStore = new GmailAccountStore({ baseDir: dataDir });
  const { creds, client } = await resolveAndVerifyGmailAccount({
    accountStore,
    requestedAccount: opts.tenantId,
    timeoutMs: config.TOOL_TIMEOUT_MS,
  });
  const tenantId = creds.accountId;

  if (!creds.configured) {
    console.error(
      `❌ Gmail credentials are not configured for account "${tenantId}". Run "npm run auth:gmail -- --account=${tenantId}".`,
    );
    process.exit(1);
  }

  const store = new SqliteTriageStore({ baseDir: dataDir });

  // --events selects where each iteration's AgentEvent envelope stream goes.
  const eventSinks: AgentEventSink[] = [];
  if (opts.events.includes("sqlite")) eventSinks.push(createStoreEventSink(store));
  if (opts.events.includes("stderr")) eventSinks.push(stderrNdjsonSink());

  const agent = createGmailAssistantAgent({ config, gmailClient: client });
  const accountDisplay = creds.emailAddress ? `${creds.emailAddress} (id: ${tenantId})` : tenantId;

  console.log("==================================================================");
  console.log(" Agent Forge — Gmail Assistant Daemon (Phase 8B)");
  console.log("==================================================================");
  console.log(`  Account:        ${accountDisplay}`);
  console.log(`  Mode:           ${opts.dryRun ? "DRY-RUN (Preview)" : "LIVE APPLY (Mutating)"}`);
  console.log(
    `  Cycle Mode:     ${
      opts.once
        ? "Single Cycle (--once)"
        : opts.schedule
          ? `Continuous (cron "${opts.schedule}", local time)`
          : `Continuous Polling (every ${opts.intervalSec}s)`
    }`,
  );
  console.log(
    `  Batch / Limit:  ${opts.batchSize} per page / max ${opts.maxTotalMessages} emails per cycle`,
  );
  console.log(
    `  Archiving:      ${opts.archive ? "ENABLED (remove INBOX for safe candidates)" : "DISABLED"}`,
  );
  console.log(
    `  Mark Read:      ${opts.markRead ? "ENABLED (remove UNREAD for safe non-actionables)" : "DISABLED"}`,
  );
  console.log(`  Query:          "${opts.query}"`);
  console.log(`  Events:         ${opts.events.length > 0 ? opts.events.join(", ") : "off"}`);
  console.log(`  PID:            ${process.pid}`);
  console.log("==================================================================\n");

  const daemon = new DaemonRunner(agent, {
    tenantId,
    intervalMs: opts.intervalSec * 1000,
    schedule: opts.schedule,
    batchSize: opts.batchSize,
    maxTotalMessages: opts.maxTotalMessages,
    query: opts.query,
    dryRun: opts.dryRun,
    // Explicit `--apply` is the local operator's approval; dry-run stays read-only.
    approvalHandler: opts.dryRun ? undefined : async () => true,
    mutationBudget: opts.dryRun ? 0 : Math.max(1, opts.maxTotalMessages * 5),
    allowArchiving: opts.archive,
    allowMarkAsRead: opts.markRead,
    delayBetweenBatchesMs: opts.delayMs,
    maxRpm: opts.rpm,
    store,
    dataDir,
    eventSinks,
    onRunStart: ({ runId, iteration, startedAt }) => {
      console.log(`[daemon] Starting cycle #${iteration} (${runId}) at ${startedAt}...`);
    },
    onRunComplete: (report, iteration) => {
      const statusStr = report.ok ? "✓ OK" : "✗ FAILED";
      console.log(
        `[daemon] Cycle #${iteration} complete (${statusStr}) in ${(report.durationMs / 1000).toFixed(1)}s: ` +
          `scanned=${report.totalScanned}, processed=${report.totalProcessed}, skipped=${report.totalSkipped}, ` +
          `tokens=${report.usage.total_tokens.toLocaleString()}`,
      );
      if (!report.ok && report.error) {
        console.error(`[daemon] Cycle #${iteration} error: ${report.error}`);
      }
    },
    onError: (err, iteration) => {
      console.error(`[daemon] Error during cycle #${iteration}:`, err.message);
    },
    onStatusChange: (status: DaemonStatus) => {
      if (status.state === "sleeping" && status.nextRunAt) {
        console.log(`[daemon] Sleeping... next cycle scheduled at ${status.nextRunAt}\n`);
      }
    },
  });

  // Cooperative Graceful Shutdown handlers
  let shuttingDown = false;
  const handleSignal = async (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[daemon] Received ${sig}, initiating graceful shutdown...`);
    await daemon.stop(10_000);
    console.log("[daemon] Daemon stopped cleanly. Goodbye!");
    process.exit(0);
  };

  process.on("SIGINT", () => void handleSignal("SIGINT"));
  process.on("SIGTERM", () => void handleSignal("SIGTERM"));

  try {
    await daemon.start(opts.once);
    // --once is the system-cron/systemd hook: a failed cycle must fail the
    // process so the orchestrator sees it instead of a silent exit 0.
    if (opts.once && daemon.getStatus().failedRuns > 0) {
      const status = daemon.getStatus();
      console.error(`[daemon] Single cycle failed: ${status.lastError ?? "unknown error"}`);
      process.exitCode = 1;
    }
  } catch (err) {
    console.error("[daemon] Fatal daemon error:", err instanceof Error ? err.message : String(err));
    await daemon.stop();
    process.exit(1);
  }
}

if (process.argv[1]?.endsWith("daemon.ts") || process.argv[1]?.endsWith("daemon.js")) {
  main().catch((err) => {
    console.error("[daemon] Unexpected error:", err);
    process.exit(1);
  });
}
