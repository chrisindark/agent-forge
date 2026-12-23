import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { EventPublisher } from "../src/core/tracing/events.js";
import { MemoryTriageStore } from "../src/agents/gmail-assistant/storage/memory-store.js";
import { SqliteTriageStore } from "../src/agents/gmail-assistant/storage/sqlite-store.js";
import type {
  TriageRecord,
  TriageRunRecord,
  TriageStore,
} from "../src/agents/gmail-assistant/storage/types.js";

function makeSampleRecord(tenantId: string, messageId: string, category = "work"): TriageRecord {
  return {
    tenantId,
    messageId,
    threadId: `th-${messageId}`,
    subject: `Subject ${messageId}`,
    sender: "boss@example.com",
    receivedAt: "2026-11-06T10:00:00Z",
    category,
    importance: "high",
    urgency: "urgent",
    actionRequired: true,
    suggestedAction: "keep",
    confidence: 0.95,
    labelsApplied: ["AI/Action Required", "AI/Important"],
    retainedInInbox: true,
    status: "applied",
    processedAt: new Date().toISOString(),
  };
}

function runTriageStoreTestSuite(name: string, storeFactory: () => TriageStore) {
  describe(`TriageStore: ${name}`, () => {
    it("records batch and checks deduplication", async () => {
      const store = storeFactory();
      await store.init();

      expect(await store.isProcessed("personal", "msg-1")).toBe(false);
      expect(await store.filterUnprocessed("personal", ["msg-1", "msg-2"])).toEqual([
        "msg-1",
        "msg-2",
      ]);

      await store.recordBatch([
        makeSampleRecord("personal", "msg-1", "finance"),
        makeSampleRecord("personal", "msg-2", "work"),
      ]);

      expect(await store.isProcessed("personal", "msg-1")).toBe(true);
      expect(await store.isProcessed("personal", "msg-2")).toBe(true);
      expect(await store.isProcessed("personal", "msg-3")).toBe(false);

      expect(await store.filterUnprocessed("personal", ["msg-1", "msg-2", "msg-3"])).toEqual([
        "msg-3",
      ]);

      const rec = await store.getRecord("personal", "msg-1");
      expect(rec?.messageId).toBe("msg-1");
      expect(rec?.category).toBe("finance");
      expect(rec?.labelsApplied).toEqual(["AI/Action Required", "AI/Important"]);

      await store.close();
    });

    it("treats failed records as retryable until a later attempt succeeds", async () => {
      const store = storeFactory();
      await store.init();

      await store.recordBatch([
        {
          ...makeSampleRecord("personal", "msg-failed"),
          status: "failed",
          error: "transient Gmail error",
        },
      ]);

      expect(await store.isProcessed("personal", "msg-failed")).toBe(false);
      expect(await store.filterUnprocessed("personal", ["msg-failed"])).toEqual(["msg-failed"]);

      await store.recordBatch([
        {
          ...makeSampleRecord("personal", "msg-failed"),
          subject: "Retried subject",
          status: "applied",
          error: undefined,
        },
      ]);

      expect(await store.isProcessed("personal", "msg-failed")).toBe(true);
      expect(await store.filterUnprocessed("personal", ["msg-failed"])).toEqual([]);
      expect((await store.getRecord("personal", "msg-failed"))?.subject).toBe("Retried subject");

      await store.close();
    });

    it("drops all data for one tenant on purge without touching other tenants", async () => {
      const store = storeFactory();
      await store.init();

      const now = new Date().toISOString();
      await store.recordBatch([
        makeSampleRecord("personal", "msg-drop-a"),
        makeSampleRecord("work", "msg-drop-b"),
      ]);
      await store.saveCheckpoint({
        tenantId: "personal",
        query: "label:INBOX",
        totalProcessed: 1,
        updatedAt: now,
      });
      await store.recordRun({
        runId: "run-drop",
        tenantId: "personal",
        command: "cleanupInbox",
        dryRun: true,
        allowArchiving: false,
        totalScanned: 1,
        totalProcessed: 1,
        totalSkipped: 0,
        status: "completed",
        startedAt: now,
      });
      await store.appendEvents("personal", [
        {
          eventId: "run-drop:0",
          runId: "run-drop",
          seq: 0,
          ts: now,
          level: "info",
          source: "gmail",
          type: "run.started",
          tenantId: "personal",
          data: {},
        },
      ]);
      expect(await store.listTenantIds()).toEqual(["personal", "work"]);

      await store.dropTenant("personal");

      expect(await store.getRecord("personal", "msg-drop-a")).toBeUndefined();
      expect(await store.getStats("personal")).toMatchObject({
        totalRecorded: 0,
      });
      expect(await store.getCheckpoint("personal", "label:INBOX")).toBeUndefined();
      expect(await store.getRun("personal", "run-drop")).toBeUndefined();
      expect(await store.listEvents("personal", "run-drop")).toEqual([]);
      expect(await store.listTenantIds()).toEqual(["work"]);

      // Other tenants survive.
      expect(await store.getRecord("work", "msg-drop-b")).toBeDefined();

      await store.close();
    });

    it("supports event tail cursors, maxEventRowid, and event pruning", async () => {
      const store = storeFactory();
      await store.init();

      const e1 = {
        eventId: "tail-1",
        runId: "tail-run-a",
        seq: 0,
        ts: "2026-11-01T00:00:00.000Z",
        level: "info" as const,
        source: "gmail" as const,
        type: "run.started",
        tenantId: "personal",
        data: {},
      };
      const e2 = {
        ...e1,
        eventId: "tail-2",
        runId: "tail-run-b",
        ts: "2026-11-02T00:00:00.000Z",
      };
      const e3 = {
        ...e1,
        eventId: "tail-3",
        runId: "tail-run-a",
        seq: 1,
        ts: "2026-11-03T00:00:00.000Z",
      };
      await store.appendEvents("personal", [e1, e2, e3]);

      const max = await store.maxEventRowid("personal");
      expect(max).toBeGreaterThan(0);
      expect(await store.maxEventRowid("work")).toBe(0);

      const page1 = await store.tailEvents("personal", 0, { limit: 1 });
      expect(page1.events.map((e) => e.eventId)).toEqual(["tail-1"]);
      expect(page1.nextRowid).toBeGreaterThan(0);
      const page2 = await store.tailEvents("personal", page1.nextRowid, { limit: 5 });
      expect(page2.events.map((e) => e.eventId)).toEqual(["tail-2", "tail-3"]);
      expect(page2.nextRowid).toBe(max);
      expect((await store.tailEvents("personal", max)).events).toEqual([]);

      const filtered = await store.tailEvents("personal", 0, { runId: "tail-run-a" });
      expect(filtered.events.map((e) => e.eventId)).toEqual(["tail-1", "tail-3"]);

      expect(await store.pruneEvents("personal", "2026-11-02T12:00:00.000Z")).toBe(2);
      expect(
        (await store.listEvents("personal", "tail-run-a", { includeDescendants: true })).map(
          (e) => e.eventId,
        ),
      ).toEqual(["tail-3"]);

      await store.close();
    });

    it("lists and reaps orphaned running runs per tenant", async () => {
      const store = storeFactory();
      await store.init();
      const baseRun = {
        command: "cleanupInbox",
        dryRun: true,
        allowArchiving: false,
        totalScanned: 0,
        totalProcessed: 0,
        totalSkipped: 0,
      };
      await store.recordRun({
        ...baseRun,
        runId: "orphan-old",
        tenantId: "personal",
        status: "running",
        startedAt: "2026-11-01T00:00:00.000Z",
      });
      await store.recordRun({
        ...baseRun,
        runId: "orphan-fresh",
        tenantId: "personal",
        status: "running",
        startedAt: "2026-11-20T00:00:00.000Z",
      });
      await store.recordRun({
        ...baseRun,
        runId: "orphan-other-tenant",
        tenantId: "work",
        status: "running",
        startedAt: "2026-11-01T00:00:00.000Z",
      });

      const cutoff = "2026-11-10T00:00:00.000Z";
      const listed = await store.listOrphanRuns("personal", cutoff);
      expect(listed.map((r) => r.runId)).toEqual(["orphan-old"]);

      const reaped = await store.reapOrphanRuns("personal", cutoff);
      expect(reaped.map((r) => r.runId)).toEqual(["orphan-old"]);
      expect(reaped[0]).toMatchObject({
        status: "failed",
        errorKind: "orphaned",
      });
      expect(reaped[0]!.error).toMatch(/orphaned/i);
      expect(reaped[0]!.finishedAt).toBeTruthy();
      expect((await store.getRun("personal", "orphan-fresh"))?.status).toBe("running");
      expect((await store.getRun("work", "orphan-other-tenant"))?.status).toBe("running");
      expect(await store.reapOrphanRuns("personal", cutoff)).toEqual([]);

      await store.close();
    });

    it("strictly isolates tenants (tenant A cannot see tenant B data)", async () => {
      const store = storeFactory();
      await store.init();

      await store.recordBatch([
        makeSampleRecord("personal", "msg-100", "personal"),
        makeSampleRecord("work", "msg-200", "work"),
      ]);

      // personal sees msg-100, but NOT msg-200
      expect(await store.isProcessed("personal", "msg-100")).toBe(true);
      expect(await store.isProcessed("personal", "msg-200")).toBe(false);
      expect(await store.getRecord("personal", "msg-200")).toBeUndefined();

      // work sees msg-200, but NOT msg-100
      expect(await store.isProcessed("work", "msg-200")).toBe(true);
      expect(await store.isProcessed("work", "msg-100")).toBe(false);
      expect(await store.getRecord("work", "msg-100")).toBeUndefined();

      // stats are strictly segregated
      const personalStats = await store.getStats("personal");
      expect(personalStats.totalRecorded).toBe(1);
      expect(personalStats.byCategory["personal"]).toBe(1);

      const workStats = await store.getStats("work");
      expect(workStats.totalRecorded).toBe(1);
      expect(workStats.byCategory["work"]).toBe(1);

      await store.close();
    });

    it("saves and retrieves pagination checkpoints", async () => {
      const store = storeFactory();
      await store.init();

      expect(await store.getCheckpoint("personal", "label:INBOX")).toBeUndefined();

      await store.saveCheckpoint({
        tenantId: "personal",
        query: "label:INBOX",
        nextPageToken: "page_token_abc",
        totalProcessed: 50,
        lastMessageDate: "2026-11-06T12:00:00Z",
        updatedAt: new Date().toISOString(),
      });

      const cp = await store.getCheckpoint("personal", "label:INBOX");
      expect(cp?.nextPageToken).toBe("page_token_abc");
      expect(cp?.totalProcessed).toBe(50);

      // Checkpoint updates idempotently
      await store.saveCheckpoint({
        tenantId: "personal",
        query: "label:INBOX",
        nextPageToken: "page_token_def",
        totalProcessed: 100,
        lastMessageDate: "2026-11-06T14:00:00Z",
        updatedAt: new Date().toISOString(),
      });

      const updatedCp = await store.getCheckpoint("personal", "label:INBOX");
      expect(updatedCp?.nextPageToken).toBe("page_token_def");
      expect(updatedCp?.totalProcessed).toBe(100);

      await store.close();
    });

    it("tracks execution runs, run-grouped records, and status updates for rollback", async () => {
      const store = storeFactory();
      await store.init();

      // 1. Record a triage run
      await store.recordRun({
        runId: "run-test-1",
        tenantId: "personal",
        command: "cleanupInbox",
        query: "label:INBOX is:unread",
        dryRun: false,
        allowArchiving: true,
        totalScanned: 10,
        totalProcessed: 2,
        totalSkipped: 8,
        status: "completed",
        startedAt: "2026-11-12T10:00:00Z",
        finishedAt: "2026-11-12T10:00:05Z",
        durationMs: 5000,
      });

      const run = await store.getRun("personal", "run-test-1");
      expect(run?.runId).toBe("run-test-1");
      expect(run?.status).toBe("completed");
      expect(run?.allowArchiving).toBe(true);

      const runs = await store.listRuns("personal");
      expect(runs.length).toBeGreaterThanOrEqual(1);
      expect(runs[0]?.runId).toBe("run-test-1");

      // 2. Record messages with runId and labelsRemoved
      await store.recordBatch([
        {
          ...makeSampleRecord("personal", "msg-rb-1", "newsletters"),
          runId: "run-test-1",
          labelsApplied: ["AI/Newsletters"],
          labelsRemoved: ["INBOX"],
          retainedInInbox: false,
          status: "applied",
        },
      ]);

      const rec = await store.getRecord("personal", "msg-rb-1");
      expect(rec?.runId).toBe("run-test-1");
      expect(rec?.labelsRemoved).toEqual(["INBOX"]);
      expect(rec?.status).toBe("applied");

      const byRun = await store.getRecordsByRun("personal", "run-test-1");
      expect(byRun).toHaveLength(1);
      expect(byRun[0]?.messageId).toBe("msg-rb-1");

      // 3. Update status to rolled_back
      await store.updateRecordStatus("personal", "msg-rb-1", "rolled_back");
      const updated = await store.getRecord("personal", "msg-rb-1");
      expect(updated?.status).toBe("rolled_back");

      await store.close();
    });

    it("persists AgentEvents dedupe-safe, tenant-isolated, with child-run listing", async () => {
      const store = storeFactory();
      await store.init();

      const parent = new EventPublisher({
        runId: "run-ev-1",
        parentRunId: "studio-run-9",
        source: "gmail",
        agent: "gmail-assistant",
        tenantId: "personal",
      });
      const child = new EventPublisher({
        runId: "run-ev-1:batch-1",
        parentRunId: "run-ev-1",
        source: "gmail",
        agent: "gmail-assistant",
        tenantId: "personal",
      });

      const e1 = parent.info("run.started", { query: "label:INBOX" });
      const e2 = child.info("llm.call", { step: 1, model: "qwen3:8b" });
      const e3 = parent.info("run.finished", { ok: true });

      await store.appendEvents("personal", [e1, e2, e3]);

      // Exact run listing, ordered chronologically
      const own = await store.listEvents("personal", "run-ev-1");
      expect(own.map((e) => e.eventId)).toEqual([e1.eventId, e3.eventId]);
      expect(own[0]).toMatchObject({
        type: "run.started",
        level: "info",
        source: "gmail",
        agent: "gmail-assistant",
        tenantId: "personal",
        parentRunId: "studio-run-9",
        data: { query: "label:INBOX" },
      });

      // Tree listing includes child batch events, interleaved chronologically
      const tree = await store.listEvents("personal", "run-ev-1", {
        includeDescendants: true,
      });
      expect(tree.map((e) => e.eventId)).toEqual([e1.eventId, e2.eventId, e3.eventId]);
      expect(tree[1]!.runId).toBe("run-ev-1:batch-1");

      // Idempotent re-append (same eventIds) does not duplicate rows
      await store.appendEvents("personal", [e1, e2, e3]);
      const treeAgain = await store.listEvents("personal", "run-ev-1", {
        includeDescendants: true,
      });
      expect(treeAgain.map((e) => e.eventId)).toEqual([e1.eventId, e2.eventId, e3.eventId]);

      // Tenant isolation: another tenant sees nothing
      const other = await store.listEvents("work", "run-ev-1", {
        includeDescendants: true,
      });
      expect(other).toEqual([]);

      await store.close();
    });

    it("round-trips extended run summary columns (parentRunId, tokens, cost, error kind)", async () => {
      const store = storeFactory();
      await store.init();

      await store.recordRun({
        runId: "run-x-1",
        tenantId: "personal",
        command: "cleanupInbox",
        dryRun: true,
        allowArchiving: false,
        totalScanned: 4,
        totalProcessed: 2,
        totalSkipped: 2,
        status: "completed",
        startedAt: "2026-11-13T10:00:00Z",
        finishedAt: "2026-11-13T10:00:03Z",
        durationMs: 3000,
        parentRunId: "studio-run-9",
        steps: 3,
        totalTokens: 1550,
        estimatedCostUsd: 0.001234,
      });

      const run = await store.getRun("personal", "run-x-1");
      expect(run).toMatchObject({
        parentRunId: "studio-run-9",
        steps: 3,
        totalTokens: 1550,
        estimatedCostUsd: 0.001234,
      });
      expect(run?.errorKind).toBeUndefined();

      // Failure path populates errorKind
      await store.recordRun({
        runId: "run-x-2",
        tenantId: "personal",
        command: "cleanupInbox",
        dryRun: true,
        allowArchiving: false,
        totalScanned: 0,
        totalProcessed: 0,
        totalSkipped: 0,
        status: "failed",
        error: "Rate limit exceeded (429): Quota exhausted",
        errorKind: "rate_limit",
        startedAt: "2026-11-13T10:01:00Z",
        finishedAt: "2026-11-13T10:01:02Z",
        durationMs: 2000,
        totalTokens: 120,
      });

      const failed = await store.getRun("personal", "run-x-2");
      expect(failed?.errorKind).toBe("rate_limit");
      expect(failed?.totalTokens).toBe(120);
      expect(failed?.parentRunId).toBeUndefined();

      await store.close();
    });
  });
}

runTriageStoreTestSuite("MemoryTriageStore", () => new MemoryTriageStore());
runTriageStoreTestSuite(
  "SqliteTriageStore (in-memory)",
  () => new SqliteTriageStore({ dbPath: ":memory:" }),
);

describe("SqliteTriageStore: schema migration", () => {
  it("migrates a pre-existing DB (old schema) without data loss", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const Database = (await import("better-sqlite3")).default;

    const dir = mkdtempSync(join(tmpdir(), "agent-forge-mig-"));
    const dbPath = join(dir, "triage.db");

    // Simulate a legacy DB created before slice 4: old triage_runs columns only
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE triage_runs (
        run_id TEXT NOT NULL PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        command TEXT NOT NULL,
        query TEXT,
        dry_run INTEGER NOT NULL,
        allow_archiving INTEGER NOT NULL,
        total_scanned INTEGER NOT NULL DEFAULT 0,
        total_processed INTEGER NOT NULL DEFAULT 0,
        total_skipped INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        error TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER
      );
      INSERT INTO triage_runs (
        run_id, tenant_id, command, dry_run, allow_archiving,
        total_scanned, total_processed, total_skipped, status, started_at
      ) VALUES ('legacy-run', 'personal', 'cleanupInbox', 1, 0, 5, 1, 4, 'completed', '2026-11-01T00:00:00Z');
    `);
    legacy.close();

    const store = new SqliteTriageStore({ dbPath });
    await store.init();

    // Legacy row survives and reads back with undefined new fields
    const legacyRun = await store.getRun("personal", "legacy-run");
    expect(legacyRun).toMatchObject({ runId: "legacy-run", status: "completed" });
    expect(legacyRun?.parentRunId).toBeUndefined();
    expect(legacyRun?.totalTokens).toBeUndefined();

    // New columns are usable after migration
    await store.recordRun({
      runId: "legacy-run",
      tenantId: "personal",
      command: "cleanupInbox",
      dryRun: true,
      allowArchiving: false,
      totalScanned: 5,
      totalProcessed: 1,
      totalSkipped: 4,
      status: "completed",
      startedAt: "2026-11-01T00:00:00Z",
      finishedAt: "2026-11-01T00:00:02Z",
      durationMs: 2000,
      parentRunId: "studio-run-9",
      totalTokens: 900,
    });
    const updated = await store.getRun("personal", "legacy-run");
    expect(updated).toMatchObject({
      parentRunId: "studio-run-9",
      totalTokens: 900,
      status: "completed",
    });

    // run_events table exists and works
    const publisher = new EventPublisher({
      runId: "mig-run",
      source: "gmail",
      agent: "gmail-assistant",
      tenantId: "personal",
    });
    const e = publisher.info("run.started", { query: "q" });
    await store.appendEvents("personal", [e]);
    const events = await store.listEvents("personal", "mig-run");
    expect(events).toHaveLength(1);
    expect(events[0]!.eventId).toBe(e.eventId);

    await store.close();
  });
});

describe("SqliteTriageStore: retention & orphan reaping", () => {
  let store: SqliteTriageStore;

  async function seedRun(
    runId: string,
    status: TriageRunRecord["status"],
    startedAt: string,
  ): Promise<void> {
    await store.recordRun({
      runId,
      tenantId: "personal",
      command: "cleanupInbox",
      dryRun: true,
      allowArchiving: false,
      totalScanned: 0,
      totalProcessed: 0,
      totalSkipped: 0,
      status,
      startedAt,
    });
  }

  async function seedEvent(
    publisher: EventPublisher,
    tenantId: string,
    type: string,
    ts: string,
  ): Promise<void> {
    const event = publisher.info(type, { seeded: true });
    // Seeded historical timestamps: write then patch ts directly via store internals
    await store.appendEvents(tenantId, [{ ...event, ts }]);
  }

  beforeAll(async () => {
    store = new SqliteTriageStore({ dbPath: ":memory:" });
    await store.init();
  });

  afterAll(async () => {
    await store.close();
  });

  it("pruneEvents deletes only events older than the cutoff, per tenant", async () => {
    const old = new EventPublisher({ runId: "prune-old", source: "gmail", tenantId: "personal" });
    const fresh = new EventPublisher({
      runId: "prune-fresh",
      source: "gmail",
      tenantId: "personal",
    });
    const other = new EventPublisher({ runId: "prune-other", source: "gmail", tenantId: "work" });

    const cutoff = "2026-11-13T00:00:00.000Z";
    await seedEvent(old, "personal", "run.started", "2026-11-01T00:00:00.000Z");
    await seedEvent(old, "personal", "run.finished", "2026-11-02T00:00:00.000Z");
    await seedEvent(fresh, "personal", "run.started", "2026-11-13T10:00:00.000Z");
    await seedEvent(other, "work", "run.started", "2026-11-01T00:00:00.000Z");

    const pruned = await store.pruneEvents("personal", cutoff);
    expect(pruned).toBe(2);

    // Old personal events gone, fresh kept, other tenant untouched
    expect(await store.listEvents("personal", "prune-old")).toEqual([]);
    expect(await store.listEvents("personal", "prune-fresh")).toHaveLength(1);
    expect(await store.listEvents("work", "prune-other")).toHaveLength(1);

    // Idempotent
    expect(await store.pruneEvents("personal", cutoff)).toBe(0);
  });

  it("pruneRuns deletes only old run summaries for one tenant", async () => {
    const cutoff = "2026-11-13T00:00:00.000Z";
    await seedRun("prune-run-old", "completed", "2026-11-01T00:00:00.000Z");
    await seedRun("prune-run-fresh", "completed", "2026-11-14T00:00:00.000Z");
    await store.recordRun({
      runId: "prune-run-other-tenant",
      tenantId: "work",
      command: "cleanupInbox",
      dryRun: true,
      allowArchiving: false,
      totalScanned: 0,
      totalProcessed: 0,
      totalSkipped: 0,
      status: "completed",
      startedAt: "2026-11-01T00:00:00.000Z",
    });

    expect(await store.pruneRuns("personal", cutoff)).toBe(1);
    expect(await store.getRun("personal", "prune-run-old")).toBeUndefined();
    expect(await store.getRun("personal", "prune-run-fresh")).toBeDefined();
    expect(await store.getRun("work", "prune-run-other-tenant")).toBeDefined();
    expect(await store.pruneRuns("personal", cutoff)).toBe(0);
  });

  it("detects and reaps orphaned runs without touching fresh or finished runs", async () => {
    const cutoff = new Date(Date.now() - 6 * 3_600_000).toISOString();
    const staleStarted = new Date(Date.now() - 24 * 3_600_000).toISOString();
    const freshStarted = new Date().toISOString();

    await seedRun("orphan-stale-1", "running", staleStarted);
    await seedRun("orphan-stale-2", "running", staleStarted);
    await seedRun("orphan-fresh", "running", freshStarted);
    await seedRun("orphan-done", "completed", staleStarted);

    const orphans = await store.listOrphanRuns("personal", cutoff);
    expect(orphans.map((r) => r.runId).sort()).toEqual(["orphan-stale-1", "orphan-stale-2"]);

    const reaped = await store.reapOrphanRuns("personal", cutoff);
    expect(reaped.map((r) => r.runId).sort()).toEqual(["orphan-stale-1", "orphan-stale-2"]);
    for (const run of reaped) {
      expect(run.status).toBe("failed");
      expect(run.errorKind).toBe("orphaned");
      expect(run.error).toContain("Orphaned");
      expect(run.finishedAt).toBeDefined();
    }

    // Fresh running run and completed run are untouched; idempotent re-run
    expect((await store.getRun("personal", "orphan-fresh"))?.status).toBe("running");
    expect((await store.getRun("personal", "orphan-done"))?.status).toBe("completed");
    expect(await store.reapOrphanRuns("personal", cutoff)).toEqual([]);
  });
});

describe("SqliteTriageStore: rejects unsafe tenant identifiers", () => {
  it("refuses path traversal tenant IDs before touching the filesystem", async () => {
    const store = new SqliteTriageStore({ dbPath: ":memory:" });
    await store.init();

    await expect(store.getStats("../escape")).rejects.toThrow(/Invalid tenant identifier/i);
    await expect(store.isProcessed("../../etc", "msg-1")).rejects.toThrow(
      /Invalid tenant identifier/i,
    );
    await expect(
      store.saveCheckpoint({
        tenantId: "a/b",
        query: "label:INBOX",
        totalProcessed: 0,
        updatedAt: new Date().toISOString(),
      }),
    ).rejects.toThrow(/Invalid tenant identifier/i);

    await store.close();
  });
});

describe("SqliteTriageStore: close is terminal", () => {
  it("refuses to reopen a connection after close", async () => {
    const store = new SqliteTriageStore({ dbPath: ":memory:" });
    await store.init();
    await store.recordRun({
      runId: "close-1",
      tenantId: "personal",
      command: "cleanupInbox",
      dryRun: true,
      allowArchiving: false,
      totalScanned: 0,
      totalProcessed: 0,
      totalSkipped: 0,
      status: "completed",
      startedAt: new Date().toISOString(),
    });

    await store.close();

    // A late run must fail loudly rather than transparently resurrect the handle.
    await expect(store.getRun("personal", "close-1")).rejects.toThrow(/closed/i);
    await expect(store.close()).resolves.toBeUndefined();
  });
});
