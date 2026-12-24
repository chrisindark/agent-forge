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
import { Pool } from "pg";
import { loadConfig } from "../src/core/config.js";
import { createStudioServer } from "../src/server/studio-server.js";
import {
  createSupabaseStudioAuthenticator,
  createSupabaseTenantResolver,
} from "../src/server/supabase-auth.js";
import type { StudioAuthenticator } from "../src/server/types.js";
import { redactText } from "../src/core/redact.js";

async function main(): Promise<void> {
  const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  const config = loadConfig();
  let supabasePool: Pool | undefined;
  let authenticator: StudioAuthenticator | undefined;
  if (config.SUPABASE_AUTH_ENABLED === "true") {
    if (!config.DATABASE_URL) {
      throw new Error(
        "DATABASE_URL is required when SUPABASE_AUTH_ENABLED=true (server-only agent_forge_app pooler URL).",
      );
    }
    supabasePool = new Pool({
      connectionString: config.DATABASE_URL,
      max: config.PG_POOL_MAX,
      idleTimeoutMillis: config.PG_POOL_IDLE_TIMEOUT_MS,
    });
    authenticator = createSupabaseStudioAuthenticator({
      supabaseUrl: config.SUPABASE_URL || undefined,
      jwksUrl: config.SUPABASE_JWKS_URL || undefined,
      issuer: config.SUPABASE_JWT_ISSUER || undefined,
      audience: config.SUPABASE_JWT_AUDIENCE,
      algorithms: config.SUPABASE_JWT_ALGORITHMS.split(",")
        .map((a) => a.trim())
        .filter(Boolean),
      adminUserIds: config.PLATFORM_ADMIN_USER_IDS.split(",")
        .map((id) => id.trim())
        .filter(Boolean),
      resolveTenantIds: createSupabaseTenantResolver(supabasePool),
    });
  }
  const server = createStudioServer({
    port,
    config,
    ...(authenticator ? { authenticator } : {}),
  });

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
    if (supabasePool) await supabasePool.end();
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
