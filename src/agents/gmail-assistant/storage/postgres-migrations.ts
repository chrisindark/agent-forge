/**
 * L9 migration runner (ADR 0005 D3).
 *
 * Canonical SQL lives in `supabase/migrations/*.sql`. The runner tracks
 * checksums in `agent_forge_schema_migrations`, takes a transaction advisory
 * lock, sets a lock timeout, and supports status/drift detection and `--to`.
 * `PostgresTriageStore.autoMigrate` is off by default; run migrations from a
 * deployment/script step using the direct/session connection.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Pool } from "pg";

export interface PostgresMigration {
  id: string;
  path: string;
  sql: string;
  checksum: string;
}

export interface PostgresMigrationStatus {
  applied: Array<{ id: string; checksum: string; appliedAt?: string }>;
  pending: string[];
  drift: Array<{ id: string; expected: string; recorded: string }>;
}

export function defaultMigrationsDir(): string {
  return resolve(
    process.env.AGENT_FORGE_MIGRATIONS_DIR ?? resolve(process.cwd(), "supabase/migrations"),
  );
}

export function loadPostgresMigrations(dir: string = defaultMigrationsDir()): PostgresMigration[] {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  return files.map((file) => {
    const path = resolve(dir, file);
    const sql = readFileSync(path, "utf8");
    return {
      id: file.replace(/\.sql$/, ""),
      path,
      sql,
      checksum: createHash("sha256").update(sql).digest("hex"),
    };
  });
}

export async function getPostgresMigrationStatus(
  pool: Pool,
  opts?: { migrationsDir?: string },
): Promise<PostgresMigrationStatus> {
  const migrations = loadPostgresMigrations(opts?.migrationsDir);
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_forge_schema_migrations (
        id TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const rows = await client.query<{ id: string; checksum: string; applied_at: Date | string }>(
      "SELECT id, checksum, applied_at FROM agent_forge_schema_migrations ORDER BY id",
    );
    const applied = rows.rows.map((r) => ({
      id: r.id,
      checksum: r.checksum,
      appliedAt: r.applied_at instanceof Date ? r.applied_at.toISOString() : String(r.applied_at),
    }));
    const byId = new Map(applied.map((a) => [a.id, a]));
    const drift = migrations
      .filter((m) => byId.has(m.id) && byId.get(m.id)!.checksum !== m.checksum)
      .map((m) => ({
        id: m.id,
        expected: m.checksum,
        recorded: byId.get(m.id)!.checksum,
      }));
    return {
      applied,
      pending: migrations.filter((m) => !byId.has(m.id)).map((m) => m.id),
      drift,
    };
  } finally {
    client.release();
  }
}

export async function runPostgresMigrations(
  pool: Pool,
  opts?: { migrationsDir?: string; to?: string },
): Promise<{ applied: string[]; skipped: string[] }> {
  const migrations = loadPostgresMigrations(opts?.migrationsDir);
  if (opts?.to && !migrations.some((m) => m.id === opts.to)) {
    throw new Error(
      `Unknown migration target "${opts.to}". Known: ${migrations.map((m) => m.id).join(", ")}`,
    );
  }
  const client = await pool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('agent_forge_schema_migrations'))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_forge_schema_migrations (
        id TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const existing = await client.query<{ id: string; checksum: string }>(
      "SELECT id, checksum FROM agent_forge_schema_migrations",
    );
    const byId = new Map(existing.rows.map((r) => [r.id, r.checksum]));

    // Drift detection: applied migration checksums must match the canonical files.
    for (const migration of migrations) {
      const recorded = byId.get(migration.id);
      if (recorded !== undefined && recorded !== migration.checksum) {
        throw new Error(
          `Migration checksum drift for "${migration.id}": applied ${recorded.slice(0, 12)} != file ${migration.checksum.slice(0, 12)}. Create a new migration instead of editing applied SQL.`,
        );
      }
    }

    for (const migration of migrations) {
      if (byId.has(migration.id)) {
        skipped.push(migration.id);
        continue;
      }
      await client.query(migration.sql);
      await client.query(
        "INSERT INTO agent_forge_schema_migrations (id, checksum) VALUES ($1, $2)",
        [migration.id, migration.checksum],
      );
      applied.push(migration.id);
      if (opts?.to && migration.id === opts.to) break;
      if (opts?.to) {
        const targetIndex = migrations.findIndex((m) => m.id === opts.to);
        const currentIndex = migrations.findIndex((m) => m.id === migration.id);
        if (currentIndex >= targetIndex) break;
      }
    }
    await client.query("COMMIT");
    return { applied, skipped };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback failure.
    }
    throw err;
  } finally {
    client.release();
  }
}

const WEAK_PASSWORDS = new Set([
  "password",
  "postgres",
  "changeme",
  "admin",
  "agent_forge",
  "agent_forge_app",
]);

export function validateAppRolePassword(
  role: string,
  password: string,
  opts?: { production?: boolean },
): void {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(role)) {
    throw new Error(`Invalid Postgres role name "${role}".`);
  }
  if (!password) {
    throw new Error("APP_DB_PASSWORD is required.");
  }
  const lowered = password.toLowerCase();
  const weak =
    password.length < 12 || WEAK_PASSWORDS.has(lowered) || lowered === role.toLowerCase();
  if (weak && opts?.production !== false) {
    throw new Error(
      "APP_DB_PASSWORD is weak/default; provide a strong random password (min 12 chars, not a default).",
    );
  }
}

export async function setAppRolePassword(
  pool: Pool,
  opts: { role?: string; password?: string; production?: boolean },
): Promise<void> {
  const role = (opts.role ?? process.env.APP_DB_ROLE ?? "agent_forge_app").trim();
  const password = opts.password ?? process.env.APP_DB_PASSWORD ?? "";
  validateAppRolePassword(role, password, { production: opts.production });
  const escaped = password.replace(/'/g, "''");
  await pool.query(`ALTER ROLE ${role} WITH LOGIN PASSWORD '${escaped}'`);
}
