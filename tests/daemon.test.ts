import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DaemonRunner,
  DaemonLockError,
  DaemonBusyError,
  createDaemonRunner,
} from "../src/agents/gmail-assistant/daemon.js";
import type { GmailAssistantAgent } from "../src/agents/gmail-assistant/agent.js";
import type { CleanupRunReport } from "../src/agents/gmail-assistant/cleanup-runner.js";
import { EventPublisher, type AgentEvent } from "../src/core/tracing/events.js";
import { emptyUsage } from "../src/core/types.js";

describe("Gmail Assistant DaemonRunner (Phase 8B)", () => {
  let tempDir: string;
  let mockAgent: GmailAssistantAgent;
  let mockCleanupInbox: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "daemon-test-"));
    mockCleanupInbox = vi.fn(async (opts?: any) => {
      const report: CleanupRunReport = {
        ok: true,
        runId: opts?.runId ?? "test-run-1",
        tenantId: opts?.tenantId ?? "personal",
        dryRun: opts?.dryRun ?? true,
        query: opts?.query ?? "label:INBOX",
        totalScanned: 10,
        totalSkipped: 2,
        totalProcessed: 8,
        batchesRun: 1,
        records: [],
        summary: {
          byCategory: { work: 4, notifications: 4 },
          actionRequiredCount: 2,
          importantCount: 3,
          reviewCount: 1,
          archiveCandidateCount: 2,
        },
        durationMs: 45,
        usage: emptyUsage(),
        checkpointSaved: true,
      };
      return report;
    });

    mockAgent = {
      systemPrompt: "test",
      registry: {} as any,
      readOnlyRegistry: {} as any,
      run: vi.fn() as any,
      classify: vi.fn() as any,
      processBatch: vi.fn() as any,
      runStepwise: vi.fn() as any,
      cleanupInbox: mockCleanupInbox as any,
      rollbackEmail: vi.fn() as any,
      rollbackRun: vi.fn() as any,
      createDaemon: vi.fn() as any,
    };
  });

  afterEach(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp dir cleanup; nothing to report if it is already gone.
    }
  });

  it("initializes with idle status and correct default options", () => {
    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "test-tenant",
      intervalMs: 60_000,
    });

    const status = daemon.getStatus();
    expect(status.state).toBe("idle");
    expect(status.tenantId).toBe("test-tenant");
    expect(status.dryRun).toBe(true);
    expect(status.intervalMs).toBe(60_000);
    expect(status.totalRuns).toBe(0);
    expect(status.consecutiveErrors).toBe(0);
  });

  it("executes a single iteration via runOnce() and updates operational status", async () => {
    const onRunStart = vi.fn();
    const onRunComplete = vi.fn();

    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "personal",
      dryRun: true,
      allowArchiving: true,
      allowMarkAsRead: true,
      onRunStart,
      onRunComplete,
    });

    const report = await daemon.runOnce();

    expect(report.ok).toBe(true);
    expect(mockCleanupInbox).toHaveBeenCalledTimes(1);
    expect(mockCleanupInbox).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "personal",
        dryRun: true,
        allowArchiving: true,
        allowMarkAsRead: true,
      }),
      expect.any(Object),
    );

    expect(onRunStart).toHaveBeenCalledTimes(1);
    expect(onRunComplete).toHaveBeenCalledTimes(1);

    const status = daemon.getStatus();
    expect(status.iteration).toBe(1);
    expect(status.totalRuns).toBe(1);
    expect(status.successfulRuns).toBe(1);
    expect(status.failedRuns).toBe(0);
    expect(status.lastRunProcessed).toBe(8);
    expect(typeof status.lastRunDurationMs).toBe("number");
    expect(typeof status.lastRunAt).toBe("string");
  });

  it("records error metrics and triggers onError when cleanupInbox fails", async () => {
    mockCleanupInbox.mockRejectedValueOnce(new Error("Rate limit exceeded 429"));
    const onError = vi.fn();

    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "personal",
      onError,
    });

    await expect(daemon.runOnce()).rejects.toThrow("Rate limit exceeded 429");

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 1);

    const status = daemon.getStatus();
    expect(status.failedRuns).toBe(1);
    expect(status.consecutiveErrors).toBe(1);
    expect(status.lastError).toContain("Rate limit exceeded 429");
  });

  it("forwards iteration events to configured sinks and skips a failing sink", async () => {
    const received: AgentEvent[] = [];
    const event = new EventPublisher({
      runId: "events-run",
      source: "gmail",
      tenantId: "events-tenant",
    }).info("run.started");

    const base = mockCleanupInbox.getMockImplementation()!;
    mockCleanupInbox.mockImplementationOnce(async (opts?: any, runOpts?: any) => {
      runOpts?.onAgentEvent?.(event);
      return base(opts);
    });

    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "events-tenant",
      eventSinks: [
        () => {
          throw new Error("sink exploded");
        },
        (e) => received.push(e),
      ],
    });

    const report = await daemon.runOnce();

    expect(report.ok).toBe(true);
    expect(received).toEqual([event]);
  });

  it("refuses to overlap iterations while a manual run is in flight", async () => {
    const base = mockCleanupInbox.getMockImplementation()!;
    let releaseRun: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    mockCleanupInbox.mockImplementationOnce(async (opts?: any) => {
      await gate;
      return base(opts);
    });

    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "overlap-tenant",
    });

    const first = daemon.runOnce();
    await vi.waitFor(() => expect(mockCleanupInbox).toHaveBeenCalledTimes(1));
    expect(daemon.getStatus().state).toBe("running");

    await expect(daemon.runOnce()).rejects.toThrow(DaemonBusyError);
    expect(mockCleanupInbox).toHaveBeenCalledTimes(1);

    releaseRun!();
    const report = await first;

    expect(report.ok).toBe(true);
    expect(mockCleanupInbox).toHaveBeenCalledTimes(1);
    // State and lock return to their pre-run values once the iteration settles.
    expect(daemon.getStatus().state).toBe("idle");
    expect(daemon.getStatus().totalRuns).toBe(1);
    expect(existsSync(join(tempDir, "tenants", "overlap-tenant", "daemon.lock"))).toBe(false);
  });

  it("refuses runOnce() while the polling loop is sleeping", async () => {
    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "busy-tenant",
      intervalMs: 10_000,
    });

    const loopPromise = daemon.start();
    await vi.waitFor(() => expect(daemon.getStatus().state).toBe("sleeping"));

    await expect(daemon.runOnce()).rejects.toThrow(DaemonBusyError);
    expect(mockCleanupInbox).toHaveBeenCalledTimes(1);

    await daemon.stop();
    await loopPromise;
    expect(daemon.getStatus().state).toBe("stopped");
  });

  it("joins the existing loop when start() is called twice", async () => {
    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "join-tenant",
      intervalMs: 10_000,
    });

    const first = daemon.start();

    let secondSettled = false;
    const second = daemon.start().then(() => {
      secondSettled = true;
    });

    // The second start() attaches to the running loop instead of resolving immediately.
    await new Promise((r) => setTimeout(r, 20));
    expect(secondSettled).toBe(false);
    expect(["running", "sleeping"]).toContain(daemon.getStatus().state);

    await daemon.stop();
    await Promise.all([first, second]);
    expect(mockCleanupInbox).toHaveBeenCalledTimes(1);
  });

  it("refuses start() while the daemon is shutting down", async () => {
    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "stopping-tenant",
      intervalMs: 10_000,
    });

    const loopPromise = daemon.start();
    const stopPromise = daemon.stop();

    await expect(daemon.start()).rejects.toThrow(DaemonBusyError);

    await stopPromise;
    await loopPromise;
    expect(daemon.getStatus().state).toBe("stopped");
  });

  it("stop() aborts and awaits an in-flight manual run", async () => {
    const base = mockCleanupInbox.getMockImplementation()!;
    let releaseRun: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    let signal: AbortSignal | undefined;
    mockCleanupInbox.mockImplementationOnce(async (opts?: any, runOpts?: any) => {
      signal = runOpts?.signal;
      await gate;
      return base(opts);
    });

    const lockFile = join(tempDir, "tenants", "manual-stop", "daemon.lock");
    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "manual-stop",
    });

    const run = daemon.runOnce();
    await vi.waitFor(() => expect(mockCleanupInbox).toHaveBeenCalledTimes(1));
    expect(daemon.getStatus().state).toBe("running");

    let stopSettled = false;
    const stopPromise = daemon.stop().then(() => {
      stopSettled = true;
    });

    // stop() aborts the run and keeps the lock until the iteration settles.
    expect(signal?.aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(stopSettled).toBe(false);
    expect(existsSync(lockFile)).toBe(true);

    releaseRun!();
    await stopPromise;
    await run;

    expect(daemon.getStatus().state).toBe("stopped");
    expect(daemon.getStatus().totalRuns).toBe(1);
    expect(existsSync(lockFile)).toBe(false);
  });

  it("keeps the tenant lock when in-flight work outlives the stop() timeout", async () => {
    const base = mockCleanupInbox.getMockImplementation()!;
    let releaseRun: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    mockCleanupInbox.mockImplementationOnce(async (opts?: any) => {
      await gate;
      return base(opts);
    });

    const lockFile = join(tempDir, "tenants", "slow-drain", "daemon.lock");
    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "slow-drain",
    });

    const run = daemon.runOnce();
    await vi.waitFor(() => expect(mockCleanupInbox).toHaveBeenCalledTimes(1));

    // The drain window closes before the aborted iteration settles.
    await daemon.stop(10);
    expect(daemon.getStatus().state).toBe("stopping");
    expect(existsSync(lockFile)).toBe(true);

    // A replacement daemon for the same tenant must not start triaging yet.
    const contender = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "slow-drain",
    });
    await expect(contender.runOnce()).rejects.toThrow(DaemonLockError);

    releaseRun!();
    await run;

    await vi.waitFor(() => expect(daemon.getStatus().state).toBe("stopped"));
    expect(existsSync(lockFile)).toBe(false);
  });

  it("refuses start() while a manual run is in flight", async () => {
    const base = mockCleanupInbox.getMockImplementation()!;
    let releaseRun: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    mockCleanupInbox.mockImplementationOnce(async (opts?: any) => {
      await gate;
      return base(opts);
    });

    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "start-during-manual",
    });

    const run = daemon.runOnce();
    await vi.waitFor(() => expect(mockCleanupInbox).toHaveBeenCalledTimes(1));

    await expect(daemon.start()).rejects.toThrow(DaemonBusyError);

    releaseRun!();
    await run;
    expect(daemon.getStatus().state).toBe("idle");
    expect(mockCleanupInbox).toHaveBeenCalledTimes(1);
  });

  it("enforces single-instance lock per tenant and rejects concurrent daemons", async () => {
    const daemon1 = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "work",
      intervalMs: 10_000,
    });

    // Start daemon1 in background
    const startPromise = daemon1.start();
    await new Promise((r) => setTimeout(r, 50));

    const lockFile = join(tempDir, "tenants", "work", "daemon.lock");
    expect(existsSync(lockFile)).toBe(true);

    // daemon2 on same tenant must fail
    const daemon2 = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "work",
      intervalMs: 10_000,
    });

    await expect(daemon2.start()).rejects.toThrow(DaemonLockError);

    // Stop daemon1
    await daemon1.stop();
    await startPromise;

    // Lockfile should be released
    expect(existsSync(lockFile)).toBe(false);
  });

  it("overwrites stale lockfiles if the previous process is dead", async () => {
    const lockDir = join(tempDir, "tenants", "stale-tenant");
    const lockFile = join(lockDir, "daemon.lock");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(lockDir, { recursive: true });

    // Write a lockfile with an unreachable PID (e.g. 99999999)
    writeFileSync(
      lockFile,
      JSON.stringify({
        pid: 99999999,
        startedAt: "2026-01-01T00:00:00.000Z",
        tenantId: "stale-tenant",
      }),
      "utf8",
    );

    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "stale-tenant",
    });

    const report = await daemon.runOnce();
    expect(report.ok).toBe(true);
    // Lockfile was acquired and released
    expect(existsSync(lockFile)).toBe(false);
  });

  it("cooperatively halts polling loop on stop()", async () => {
    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "loop-tenant",
      intervalMs: 50, // fast polling for test
    });

    const runPromise = daemon.start();
    // Allow first iteration to complete and enter sleeping state
    await new Promise((r) => setTimeout(r, 80));

    expect(daemon.getStatus().state).toBe("sleeping");
    expect(daemon.getStatus().totalRuns).toBeGreaterThanOrEqual(1);

    await daemon.stop();
    await runPromise;

    expect(daemon.getStatus().state).toBe("stopped");
  });

  it("rejects an invalid or never-firing cron schedule in the constructor", () => {
    expect(() => new DaemonRunner(mockAgent, { dataDir: tempDir, schedule: "not a cron" })).toThrow(
      /Invalid cron expression/,
    );

    expect(() => new DaemonRunner(mockAgent, { dataDir: tempDir, schedule: "0 0 30 2 *" })).toThrow(
      /can never fire/,
    );
  });

  it("runs on a cron schedule and reports the next occurrence", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 15, 10, 30, 20)); // local time
    try {
      const daemon = new DaemonRunner(mockAgent, {
        dataDir: tempDir,
        tenantId: "cron-tenant",
        schedule: "*/15 * * * *",
      });

      const loop = daemon.start();
      await vi.advanceTimersByTimeAsync(10);

      let status = daemon.getStatus();
      expect(status.schedule).toBe("*/15 * * * *");
      expect(status.iteration).toBe(1);
      expect(status.state).toBe("sleeping");
      expect(status.nextRunAt).toBe(new Date(2026, 0, 15, 10, 45).toISOString());

      await vi.advanceTimersByTimeAsync(15 * 60_000);

      status = daemon.getStatus();
      expect(status.iteration).toBe(2);
      expect(status.state).toBe("sleeping");
      expect(status.nextRunAt).toBe(new Date(2026, 0, 15, 11, 0).toISOString());

      await daemon.stop();
      await loop;
      expect(daemon.getStatus().state).toBe("stopped");
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards approval handler and mutation budget to cleanupInbox", async () => {
    const approvalHandler = async () => true;
    const daemon = new DaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "apply-tenant",
      dryRun: false,
      approvalHandler,
      mutationBudget: 25,
    });

    await daemon.runOnce();

    const callOpts = mockCleanupInbox.mock.calls[0]?.[0];
    expect(callOpts?.dryRun).toBe(false);
    expect(callOpts?.approvalHandler).toBe(approvalHandler);
    expect(callOpts?.mutationBudget).toBe(25);
  });

  it("constructs via factory createDaemonRunner", () => {
    const daemon = createDaemonRunner(mockAgent, {
      dataDir: tempDir,
      tenantId: "factory-test",
    });

    expect(daemon).toBeInstanceOf(DaemonRunner);
    expect(daemon.getStatus().tenantId).toBe("factory-test");
  });
});
