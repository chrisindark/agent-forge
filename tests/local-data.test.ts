import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { disconnectLocalGmailAccount } from "../src/agents/gmail-assistant/local-data.js";
import { GmailAccountStore } from "../src/tools/gmail/account-store.js";
import { SqliteTriageStore } from "../src/agents/gmail-assistant/storage/sqlite-store.js";
import { AuditLog } from "../src/core/tracing/audit-log.js";
import { EventPublisher } from "../src/core/tracing/events.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function seedTenant(dir: string, tenantId: string): Promise<void> {
  const store = new SqliteTriageStore({ baseDir: dir });
  await store.init();
  const now = new Date().toISOString();
  await store.recordBatch([
    {
      tenantId,
      messageId: `msg-${tenantId}`,
      threadId: "t1",
      subject: "Private subject",
      sender: "someone@example.com",
      category: "work",
      importance: "normal",
      urgency: "none",
      actionRequired: false,
      confidence: 0.9,
      labelsApplied: [],
      retainedInInbox: true,
      status: "dry_run",
      processedAt: now,
    },
  ]);
  await store.saveCheckpoint({ tenantId, query: "label:INBOX", totalProcessed: 1, updatedAt: now });
  await store.recordRun({
    runId: `run-${tenantId}`,
    tenantId,
    command: "cleanupInbox",
    dryRun: true,
    allowArchiving: false,
    totalScanned: 1,
    totalProcessed: 1,
    totalSkipped: 0,
    status: "completed",
    startedAt: now,
  });
  const publisher = new EventPublisher({ runId: `run-${tenantId}`, source: "gmail", tenantId });
  await store.appendEvents(tenantId, [publisher.info("run.started", { tenantId })]);
  await store.close();
}

describe("L6 local data disconnect/purge helper", () => {
  it("revokes, deletes encrypted credentials, purges tenant data, and audits", async () => {
    const dir = makeTempDir("agent-forge-l6-disconnect-");
    const accountStore = new GmailAccountStore({ baseDir: dir });
    accountStore.upsertAccount(
      {
        id: "work",
        label: "Work",
        emailAddress: "work@example.com",
        refreshToken: "l6-refresh-secret",
        accessToken: "l6-access-secret",
      },
      true,
    );
    await seedTenant(dir, "work");
    const dbPath = resolve(dir, "work", "triage.db");
    expect(existsSync(dbPath)).toBe(true);

    const revokeBodies: string[] = [];
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === "https://oauth2.googleapis.com/revoke") {
        revokeBodies.push(String(init?.body ?? ""));
        return new Response("", { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;
    const auditLog = new AuditLog(join(dir, "audit.jsonl"));

    const result = await disconnectLocalGmailAccount({
      accountId: "work",
      dataDir: dir,
      accountStore,
      env: {},
      fetchImpl: fetchMock,
      actor: "tester",
      reason: "l6-test",
      auditLog,
    });

    expect(result).toMatchObject({
      accountId: "work",
      removed: true,
      revoked: true,
      purged: true,
      envFallbackRemains: false,
    });
    expect(revokeBodies).toEqual(["token=l6-refresh-secret"]);
    expect(existsSync(dbPath)).toBe(false);

    const accountsRaw = readFileSync(join(dir, "gmail-accounts.json"), "utf8");
    expect(accountsRaw).not.toContain("l6-refresh-secret");
    expect(accountsRaw).not.toContain("l6-access-secret");
    expect(accountsRaw).not.toContain('"work"');

    const auditRaw = readFileSync(auditLog.filePath, "utf8");
    expect(auditRaw).not.toContain("l6-refresh-secret");
    const entry = JSON.parse(auditRaw.trim()) as any;
    expect(entry).toMatchObject({
      action: "gmail_account.disconnect",
      actor: "tester",
      accountId: "work",
      tenantId: "work",
      reason: "l6-test",
      result: "ok",
      removed: true,
      revoked: true,
      purged: true,
    });
    expect(result.auditTs).toBe(entry.ts);
  });

  it("still deletes and purges when revocation fails, recording the redacted failure", async () => {
    const dir = makeTempDir("agent-forge-l6-revoke-fail-");
    const accountStore = new GmailAccountStore({ baseDir: dir });
    accountStore.upsertAccount({ id: "work", label: "Work", refreshToken: "secret-ref-fail" });
    await seedTenant(dir, "work");

    const fetchMock = (async () =>
      new Response("revocation unavailable Bearer secret-token", {
        status: 503,
      })) as unknown as typeof fetch;
    const auditLog = new AuditLog(join(dir, "audit.jsonl"));
    const result = await disconnectLocalGmailAccount({
      accountId: "work",
      dataDir: dir,
      accountStore,
      env: {},
      fetchImpl: fetchMock,
      auditLog,
    });

    expect(result.removed).toBe(true);
    expect(result.revoked).toBe(false);
    expect(result.revokeError).toMatch(/revocation unavailable/i);
    expect(result.revokeError).not.toContain("secret-token");
    expect(result.purged).toBe(true);
    expect(existsSync(resolve(dir, "work", "triage.db"))).toBe(false);

    const auditRaw = readFileSync(auditLog.filePath, "utf8");
    expect(auditRaw).not.toContain("secret-token");
    const entry = JSON.parse(auditRaw.trim()) as any;
    expect(entry.revoked).toBe(false);
    expect(entry.purged).toBe(true);
    expect(entry.revokeError).toMatch(/revocation unavailable/i);
  });

  it("reports remaining legacy .env token fallback and purges tenant data", async () => {
    const dir = makeTempDir("agent-forge-l6-env-");
    const accountStore = new GmailAccountStore({ baseDir: dir });
    await seedTenant(dir, "personal");

    const env = { GMAIL_REFRESH_TOKEN: "env-refresh-secret", GMAIL_CLIENT_ID: "cid" };
    const fetchMock = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
    const result = await disconnectLocalGmailAccount({
      accountId: "personal",
      dataDir: dir,
      accountStore,
      env,
      fetchImpl: fetchMock,
      auditLog: new AuditLog(join(dir, "audit.jsonl")),
    });

    expect(result).toMatchObject({
      removed: false,
      revoked: true,
      purged: true,
      envFallbackRemains: true,
    });
    expect(existsSync(resolve(dir, "personal", "triage.db"))).toBe(false);
  });
});
