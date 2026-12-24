#!/usr/bin/env node
/**
 * L9 database migration CLI (ADR 0005 D3).
 *
 * Usage:
 *   npm run db:migrate              # apply pending migrations
 *   npm run db:status               # print applied/pending/drift
 *   npm run db:set-role-password    # set APP_DB_ROLE password from APP_DB_PASSWORD
 *   tsx scripts/db-migrate.ts --to=0002_app_role_and_grants
 *
 * Connection: MIGRATION_DATABASE_URL || DIRECT_URL || DATABASE_URL.
 */
import "dotenv/config";
import { Pool } from "pg";
import {
  getPostgresMigrationStatus,
  runPostgresMigrations,
  setAppRolePassword,
} from "../src/agents/gmail-assistant/storage/postgres-migrations.js";

function parseArgs(args: string[]): { status: boolean; setRolePassword: boolean; to?: string } {
  const opts: { status: boolean; setRolePassword: boolean; to?: string } = {
    status: false,
    setRolePassword: false,
  };
  for (const arg of args) {
    if (arg === "--status") opts.status = true;
    else if (arg === "--set-role-password") opts.setRolePassword = true;
    else if (arg.startsWith("--to=")) opts.to = arg.slice("--to=".length).trim();
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: db-migrate.ts [--status] [--to=<migration-id>] [--set-role-password]\nUses MIGRATION_DATABASE_URL || DIRECT_URL || DATABASE_URL.",
      );
      process.exit(0);
    }
  }
  return opts;
}

function makePool(connectionString: string): Pool {
  const sslMode = (process.env.DATABASE_SSL ?? "require").trim();
  const ssl =
    sslMode === "disable"
      ? false
      : {
          rejectUnauthorized:
            (process.env.DATABASE_SSL_REJECT_UNAUTHORIZED ?? "true").trim() !== "false",
          ...(process.env.DATABASE_SSL_ROOT_CERT ? { ca: process.env.DATABASE_SSL_ROOT_CERT } : {}),
        };
  return new Pool({
    connectionString,
    ssl: connectionString.includes("sslmode=disable") ? false : ssl,
    max: 1,
    connectionTimeoutMillis: 15_000,
  });
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const connectionString = (
    process.env.MIGRATION_DATABASE_URL ||
    process.env.DIRECT_URL ||
    process.env.DATABASE_URL ||
    ""
  ).trim();
  if (!connectionString) {
    console.error(
      "❌ MIGRATION_DATABASE_URL (or DIRECT_URL/DATABASE_URL) is required for database commands.",
    );
    process.exit(1);
  }
  const pool = makePool(connectionString);
  try {
    if (opts.setRolePassword) {
      await setAppRolePassword(pool, {
        role: process.env.APP_DB_ROLE,
        password: process.env.APP_DB_PASSWORD,
        production: process.env.NODE_ENV === "production",
      });
      console.log(
        `✅ Set password + LOGIN for role "${process.env.APP_DB_ROLE ?? "agent_forge_app"}".`,
      );
      return;
    }
    if (opts.status) {
      const status = await getPostgresMigrationStatus(pool);
      console.log(`Applied: ${status.applied.length}`);
      for (const row of status.applied) console.log(`  ✔ ${row.id} (${row.checksum.slice(0, 12)})`);
      console.log(`Pending: ${status.pending.length}`);
      for (const id of status.pending) console.log(`  • ${id}`);
      if (status.drift.length > 0) {
        console.error("Drift detected:");
        for (const d of status.drift) {
          console.error(
            `  ✖ ${d.id}: applied ${d.recorded.slice(0, 12)} != file ${d.expected.slice(0, 12)}`,
          );
        }
        process.exitCode = 1;
      }
      return;
    }
    const result = await runPostgresMigrations(pool, { to: opts.to });
    console.log(`Applied ${result.applied.length} migration(s), skipped ${result.skipped.length}.`);
    for (const id of result.applied) console.log(`  ✔ ${id}`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(`❌ db-migrate failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
