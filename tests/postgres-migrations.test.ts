import { describe, expect, it } from "vitest";
import {
  loadPostgresMigrations,
  validateAppRolePassword,
} from "../src/agents/gmail-assistant/storage/postgres-migrations.js";

describe("L9 migration runner helpers", () => {
  it("loads canonical ordered SQL migrations with checksums", () => {
    const migrations = loadPostgresMigrations();
    expect(migrations.map((m) => m.id)).toEqual([
      "0001_triage_store",
      "0002_app_role_and_grants",
      "0003_rls_helpers_and_policies",
    ]);
    for (const m of migrations) {
      expect(m.checksum).toMatch(/^[a-f0-9]{64}$/);
      expect(m.sql).toMatch(/CREATE TABLE|CREATE ROLE|CREATE OR REPLACE FUNCTION/);
    }
    expect(migrations[0]!.sql).toContain("account_id");
    expect(migrations[1]!.sql).toContain("NOBYPASSRLS");
    expect(migrations[2]!.sql).toContain("ENABLE ROW LEVEL SECURITY");
  });

  it("rejects weak/default app-role passwords", () => {
    expect(() => validateAppRolePassword("agent_forge_app", "")).toThrow(/APP_DB_PASSWORD/);
    expect(() => validateAppRolePassword("agent_forge_app", "short")).toThrow(/weak|default/i);
    expect(() => validateAppRolePassword("agent_forge_app", "password")).toThrow(/weak|default/i);
    expect(() => validateAppRolePassword("agent_forge_app", "agent_forge_app")).toThrow(
      /weak|default/i,
    );
    expect(() => validateAppRolePassword("bad role!", "a-strong-random-password-123")).toThrow(
      /Invalid Postgres role/,
    );
    expect(() =>
      validateAppRolePassword("agent_forge_app", "a-strong-random-password-123", {
        production: true,
      }),
    ).not.toThrow();
  });
});
