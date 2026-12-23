#!/usr/bin/env node
/**
 * scripts/rollback.ts
 *
 * Command-line runner for rolling back applied Gmail Assistant actions:
 * - Restores removed INBOX labels for archived messages.
 * - Removes newly applied AI/* labels.
 * - Updates SQLite audit records with status 'rolled_back'.
 *
 * Usage:
 *   npx tsx scripts/rollback.ts [options]
 *   npm run rollback -- [options]
 *
 * Options:
 *   --tenant=<id>        Tenant identifier (default: "personal")
 *   --run=<runId>        Roll back all actions from a specific run
 *   --message=<id>       Roll back actions for a single email message
 *   --list               List recent applied runs and rollable records
 *   --help, -h           Show this help message
 *
 * Examples:
 *   npx tsx scripts/rollback.ts --list
 *   npx tsx scripts/rollback.ts --run=cleanup-1710000000000-a1b2c3
 *   npx tsx scripts/rollback.ts --message=18e9508d4b312a10
 */

import "dotenv/config";
import { resolve } from "node:path";
import { loadConfig } from "../src/core/config.js";
import { createGmailAssistantAgent } from "../src/agents/gmail-assistant/agent.js";
import { SqliteTriageStore } from "../src/agents/gmail-assistant/storage/sqlite-store.js";
import {
  GmailAccountStore,
  resolveAndVerifyGmailAccount,
} from "../src/tools/gmail/account-store.js";

interface CliOptions {
  tenantId?: string;
  runId?: string;
  messageId?: string;
  list: boolean;
  help: boolean;
}

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    list: false,
    help: false,
  };

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--list") {
      options.list = true;
    } else if (arg.startsWith("--account=")) {
      options.tenantId = arg.slice("--account=".length).trim() || undefined;
    } else if (arg.startsWith("--tenant=")) {
      options.tenantId = arg.slice("--tenant=".length).trim() || undefined;
    } else if (arg.startsWith("--run=")) {
      options.runId = arg.slice("--run=".length).trim();
    } else if (arg.startsWith("--message=")) {
      options.messageId = arg.slice("--message=".length).trim();
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`
Gmail Assistant — Action Rollback & Undo CLI

Usage:
  npx tsx scripts/rollback.ts [options]
  npm run rollback -- [options]

Options:
  --tenant=<id>      Tenant identifier (default: "personal")
  --run=<runId>      Roll back all applied label mutations for a specific triage run
  --message=<id>     Roll back applied label mutations for a single email message
  --list             List recent applied runs and candidate messages
  --help, -h         Show this help message

What Rollback Does:
  - Re-adds the INBOX label if the email was archived (reversing archive actions).
  - Removes any AI/* taxonomy labels applied during that run (reversing labeling actions).
  - Updates the SQLite database record status to "rolled_back".
  - Completely non-destructive: zero emails deleted.

Examples:
  # List recent runs:
  npm run rollback -- --list

  # Roll back a whole run:
  npm run rollback -- --run=cleanup-1731454000000-xyz

  # Roll back a specific email:
  npm run rollback -- --message=msg-12345
`);
}

async function main(): Promise<void> {
  const cliArgs = process.argv.slice(2);
  const opts = parseArgs(cliArgs);

  if (opts.help) {
    printHelp();
    return;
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
  const accountDisplay = creds.emailAddress ? `${creds.emailAddress} (id: ${tenantId})` : tenantId;

  const store = new SqliteTriageStore({
    baseDir: dataDir,
  });
  store.init();

  if (opts.list || (!opts.runId && !opts.messageId)) {
    console.log(`\n=== Recent Triage Runs for Account "${accountDisplay}" ===\n`);
    const runs = store.listRuns ? store.listRuns(tenantId, 10) : [];
    if (runs.length === 0) {
      console.log("  (No runs recorded yet in SQLite)");
    } else {
      for (const r of runs) {
        console.log(
          `Run: ${r.runId}\n` +
            `  Command:    ${r.command}\n` +
            `  Status:     ${r.status}\n` +
            `  Mode:       ${r.dryRun ? "DRY-RUN (preview)" : "APPLIED"}\n` +
            `  Archiving:  ${r.allowArchiving ? "YES" : "NO"}\n` +
            `  Processed:  ${r.totalProcessed} email(s)\n` +
            `  Started:    ${r.startedAt}\n`,
        );
      }
    }

    const appliedRecords = store.listRecords
      ? store.listRecords(tenantId, { status: "applied", limit: 10 })
      : [];
    console.log(`=== Recent Applied Messages (Rollable) ===\n`);
    if (appliedRecords.length === 0) {
      console.log("  (No applied messages currently recorded)");
    } else {
      for (const m of appliedRecords) {
        console.log(
          `Message ID: ${m.messageId} (Run: ${m.runId || "n/a"})\n` +
            `  From:      ${m.sender || "(unknown)"}\n` +
            `  Subject:   ${m.subject || "(no subject)"}\n` +
            `  Labels:    ${m.labelsApplied.join(", ") || "(none)"}\n` +
            `  Archived:  ${m.retainedInInbox ? "No (in inbox)" : "Yes (INBOX removed)"}\n`,
        );
      }
    }

    if (!opts.runId && !opts.messageId) {
      console.log("Tip: Specify --run=<runId> or --message=<id> to execute a rollback.\n");
      store.close();
      return;
    }
  }

  const agent = createGmailAssistantAgent({ config, gmailClient: client });

  // Explicit local operator CLI: running this command is the rollback approval.
  const rollbackOpts = { approvalHandler: async () => true };

  if (opts.runId) {
    console.log(`\nRolling back entire run: ${opts.runId} on ${accountDisplay}...`);
    const result = await agent.rollbackRun(tenantId, opts.runId, store, rollbackOpts);
    console.log(
      `\nRollback Run Summary:\n` +
        `  Total Attempted:  ${result.totalAttempted}\n` +
        `  Successfully Rolled Back: ${result.totalRolledBack}\n` +
        `  Failed:           ${result.totalFailed}\n`,
    );
    for (const item of result.items) {
      if (item.success) {
        console.log(
          `  ✔ [${item.messageId}] Restored: [${item.labelsRestored.join(", ")}], Removed: [${item.labelsRemoved.join(", ")}]`,
        );
      } else {
        console.error(`  ✖ [${item.messageId}] Error: ${item.error}`);
      }
    }
  } else if (opts.messageId) {
    console.log(`\nRolling back message: ${opts.messageId} on ${accountDisplay}...`);
    const result = await agent.rollbackEmail(tenantId, opts.messageId, store, rollbackOpts);
    if (result.success) {
      console.log(
        `\n✔ Message ${opts.messageId} rolled back successfully!\n` +
          `  Restored labels: [${result.labelsRestored.join(", ")}]\n` +
          `  Removed labels:  [${result.labelsRemoved.join(", ")}]\n`,
      );
    } else {
      console.error(`\n✖ Failed to rollback message ${opts.messageId}: ${result.error}\n`);
    }
  }

  store.close();
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
