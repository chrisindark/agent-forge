#!/usr/bin/env node
/**
 * scripts/studio.ts
 *
 * Boots the Agent Forge Studio Control Plane & Observability Server (Milestone 6).
 *
 * Usage:
 *   npx tsx scripts/studio.ts
 *   npm run studio
 *   PORT=8080 npm run studio
 *   STUDIO_AUTH_TOKEN=… npm run studio   # require a bearer token / cookie
 */
import "dotenv/config";
import { createStudioServer } from "../src/server/studio-server.js";
import { redactText } from "../src/core/redact.js";

async function main(): Promise<void> {
  const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  const server = createStudioServer({ port });

  const { url } = await server.start();

  console.log("\n================================================================================");
  console.log("             AGENT FORGE STUDIO — CONTROL PLANE & DASHBOARD                     ");
  console.log("================================================================================");
  console.log(`🚀 Web Studio is running live at: http://localhost:${port} (${url})`);
  console.log("📂 Storage directory:             ./data/");
  if (process.env.STUDIO_AUTH_TOKEN?.trim()) {
    console.log(
      `🔐 Access token required. Open ${url}/?token=<STUDIO_AUTH_TOKEN> once to unlock the dashboard,\n` +
        "   or send `Authorization: Bearer <STUDIO_AUTH_TOKEN>` to the API.",
    );
  } else {
    console.log(
      "⚠️  No STUDIO_AUTH_TOKEN set — any local process that reaches this port can drive Studio.",
    );
  }
  console.log("\nDashboard features available in your browser:");
  console.log("  • Multi-Account Gmail Switcher (+ Add Account using shared OAuth client)");
  console.log("  • Interactive Triage Batch Trigger (Dry-Run Preview or Apply Labels)");
  console.log("  • Review proposed labels (AI/Finance, AI/Notifications, etc.)");
  console.log("  • Review Inbox Policy decisions (Keep in Inbox vs Archive Candidate)");
  console.log("  • Observability tab: latency breakdowns, tokens, and step-by-step traces");
  console.log("--------------------------------------------------------------------------------");
  console.log("Press Ctrl+C to stop the studio server.\n");

  const cleanup = async (): Promise<void> => {
    console.log("\nShutting down Studio Server...");
    await server.stop();
    process.exit(0);
  };

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
}

main().catch((err) => {
  console.error(
    "Failed to start Studio Server:",
    redactText(err instanceof Error ? err.message : String(err)),
  );
  process.exit(1);
});
