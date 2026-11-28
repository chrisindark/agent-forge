// scripts/demo-triage-one-email.ts
import "dotenv/config";
import { loadConfig } from "../src/core/config.js";
import { createGmailAssistantAgent } from "../src/agents/gmail-assistant/agent.js";

async function main() {
  const config = loadConfig();
  const agent = createGmailAssistantAgent({ config });

  console.log("Fetching and analyzing 1 email in dry-run mode...");
  const report = await agent.processBatch({
    batchSize: 1, // Only 1 email
    dryRun: true, // Safe: does not modify or apply labels to your mailbox
    query: "label:INBOX", // Or a specific email: 'subject:"Weekly Digest"' or 'from:user@domain.com'
  });

  if (!report.ok) {
    console.error("Batch triage failed:", report.error);
    return;
  }

  console.log(
    `\nProcessed ${report.totalProcessed} email(s) in ${report.durationMs}ms`,
  );
  console.log("Summary:", report.summary);

  const [record] = report.records;
  if (record) {
    console.log("\n--- Email Record ---");
    console.log(`From:    ${record.from}`);
    console.log(`Subject: ${record.subject}`);
    console.log(`Snippet: ${record.snippet}`);
    console.log("\n--- Model Classification ---");
    console.log(JSON.stringify(record.classification, null, 2));
    console.log("\n--- Deterministic Policy Decision ---");
    console.log(`Keep in Inbox:   ${record.policy.keepInInbox}`);
    console.log(
      `Labels to apply: ${record.policy.labelsToApply.join(", ") || "(none)"}`,
    );
    console.log(
      `Labels to remove: ${record.policy.labelsToRemove.join(", ") || "(none)"}`,
    );
    console.log(`Archive Candidate: ${record.policy.archiveCandidate}`);
    console.log(`Reason: ${record.policy.reason}`);
    console.log(`Reasons: ${record.policy.reasons.join(", ") || "(none)"}`);
  } else {
    console.log("No unread emails matched the query.");
  }
}

main().catch(console.error);
