/**
 * Continuous / Cron Polling Service Daemon for Gmail Assistant — Phase 8B.
 *
 * Implements unattended background execution:
 * - Configurable interval polling (default 5m) or a five-field cron schedule, with
 *   exponential backoff on errors.
 * - Single-instance file lock to prevent concurrent daemon processes per tenant.
 * - Overlap guard: at most one triage iteration runs at a time inside a runner, so manual
 *   runOnce() calls cannot interleave with the polling loop.
 * - Graceful lifecycle management: handles SIGINT/SIGTERM, honors AbortSignal, aborts and awaits
 *   whichever work is in flight (polling loop or manual run), and cleans up lockfiles.
 * - Opt-in read status management and policy-governed archiving.
 */
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import {
  parseCronExpression,
  InvalidCronExpressionError,
  type CronSchedule,
} from "../../core/cron.js";
import type { AgentEventSink } from "../../core/tracing/events.js";
import type { ToolApprovalHandler } from "../../core/types.js";
import type { GmailAssistantAgent } from "./agent.js";
import type { CleanupRunReport, InboxCleanupOptions } from "./cleanup-runner.js";
import type { GmailRunOptions } from "./types.js";
import type { TriageStore } from "./storage/types.js";

export type DaemonState = "idle" | "running" | "sleeping" | "stopping" | "stopped";

export interface DaemonOptions {
  /** Tenant identifier for database and lockfile segregation (default: "personal"). */
  tenantId?: string;
  /**
   * Polling interval between cleanup batches in milliseconds (default: 300,000ms = 5 minutes).
   * Ignored when `schedule` is set.
   */
  intervalMs?: number;
  /**
   * Five-field cron expression (`minute hour day-of-month month day-of-week`) in the
   * process's local timezone. When set, the loop waits for the next occurrence instead
   * of `intervalMs`; malformed or never-firing expressions are rejected in the constructor.
   */
  schedule?: string;
  /** Batch size per page (1 to 50, default: 20). */
  batchSize?: number;
  /** Maximum total messages to process per iteration before sleeping (default: 50). */
  maxTotalMessages?: number;
  /** Gmail search query filter (default: "label:INBOX"). */
  query?: string;
  /** When true (default), previews proposed actions without modifying Gmail. */
  dryRun?: boolean;
  /** Approval gate for non-dry-run mutations. Omit to fail closed (mutations blocked). */
  approvalHandler?: ToolApprovalHandler;
  /** Max mutating Gmail operations per iteration. Default: 0 (read-only). */
  mutationBudget?: number;
  /** When true, allows removing INBOX label for verified safe archive candidates (default: false). */
  allowArchiving?: boolean;
  /** When true, allows removing UNREAD label for verified safe non-actionable emails (default: false). */
  allowMarkAsRead?: boolean;
  /** Resume from saved pagination checkpoint (default: true). */
  resume?: boolean;
  /** Optional delay in milliseconds between individual batches inside a run (default: 300ms). */
  delayBetweenBatchesMs?: number;
  /** Target requests-per-minute rate limit pacing (e.g. 15 for Gemini API). */
  maxRpm?: number;
  /** Base data directory for tenant databases and lockfiles (default: "data"). */
  dataDir?: string;
  /** Backing triage store (defaults to tenant SqliteTriageStore). */
  store?: TriageStore;
  /** Maximum consecutive errors before extending sleep interval (default: 5). */
  maxConsecutiveErrors?: number;
  /** Backoff sleep time in milliseconds after consecutive failures (default: 30,000ms). */
  backoffOnErrorMs?: number;
  /** Single instance file lock enforcement (default: true). */
  singleInstanceLock?: boolean;
  /** Callback fired when an iteration starts. */
  onRunStart?: (info: { runId: string; iteration: number; startedAt: string }) => void;
  /** Callback fired when an iteration completes. */
  onRunComplete?: (report: CleanupRunReport, iteration: number) => void;
  /** Callback fired when an iteration fails. */
  onError?: (error: Error, iteration: number) => void;
  /** Callback fired whenever daemon state transitions. */
  onStatusChange?: (status: DaemonStatus) => void;
  /**
   * Sinks that receive the `AgentEvent` envelope stream of every iteration
   * (e.g. `createStoreEventSink(store)` and `stderrNdjsonSink()`). Diagnostics
   * only: a throwing sink is skipped and never fails the run.
   */
  eventSinks?: readonly AgentEventSink[];
}

export interface DaemonStatus {
  state: DaemonState;
  tenantId: string;
  dryRun: boolean;
  intervalMs: number;
  /** Cron expression in effect, when the runner is schedule-driven. */
  schedule?: string;
  iteration: number;
  totalRuns: number;
  successfulRuns: number;
  failedRuns: number;
  consecutiveErrors: number;
  startedAt?: string;
  lastRunAt?: string;
  lastRunDurationMs?: number;
  lastRunProcessed?: number;
  nextRunAt?: string;
  lastError?: string;
  activeRunId?: string;
  uptimeMs: number;
}

export class DaemonLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonLockError";
  }
}

/**
 * Raised when an iteration is requested while this runner is already running one
 * (polling loop, manual run, or shutdown in progress).
 */
export class DaemonBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonBusyError";
  }
}

export class DaemonRunner {
  /** Largest delay a single `setTimeout` honors (2^31 - 1 ms). */
  private static readonly MAX_TIMER_MS = 2_147_483_647;

  private state: DaemonState = "idle";
  private iteration = 0;
  private totalRuns = 0;
  private successfulRuns = 0;
  private failedRuns = 0;
  private consecutiveErrors = 0;
  private startedAt?: string;
  private lastRunAt?: string;
  private lastRunDurationMs?: number;
  private lastRunProcessed?: number;
  private nextRunAt?: string;
  private lastError?: string;
  private activeRunId?: string;

  private activeAbortController?: AbortController;
  private sleepTimeout?: NodeJS.Timeout;
  private sleepResolve?: () => void;
  private runPromise?: Promise<void>;
  /** Manual runOnce() in flight; tracked separately so stop() can abort and await it. */
  private inFlightRun?: Promise<CleanupRunReport>;
  private isStopping = false;
  /** Memoizes a shutdown so concurrent/duplicate stop() calls share one drain. */
  private stopPromise?: Promise<void>;

  private readonly tenantId: string;
  private readonly intervalMs: number;
  private readonly schedule?: CronSchedule;
  private readonly batchSize: number;
  private readonly maxTotalMessages: number;
  private readonly query: string;
  private readonly dryRun: boolean;
  private readonly approvalHandler?: ToolApprovalHandler;
  private readonly mutationBudget: number;
  private readonly allowArchiving: boolean;
  private readonly allowMarkAsRead: boolean;
  private readonly resume: boolean;
  private readonly delayBetweenBatchesMs: number;
  private readonly maxRpm?: number;
  private readonly dataDir: string;
  private readonly lockPath: string;
  private readonly store?: TriageStore;
  private readonly maxConsecutiveErrors: number;
  private readonly backoffOnErrorMs: number;
  private readonly singleInstanceLock: boolean;
  private readonly eventSinks: readonly AgentEventSink[];

  constructor(
    private readonly agent: GmailAssistantAgent,
    private readonly options: DaemonOptions = {},
  ) {
    this.tenantId = options.tenantId ?? "personal";
    this.intervalMs = Math.max(1000, options.intervalMs ?? 300_000);
    this.batchSize = Math.max(1, Math.min(options.batchSize ?? 20, 50));
    this.maxTotalMessages = options.maxTotalMessages ?? 50;
    this.query = options.query ?? "label:INBOX";
    this.dryRun = options.dryRun ?? true;
    this.approvalHandler = options.approvalHandler;
    this.mutationBudget = options.mutationBudget ?? 0;
    this.allowArchiving = options.allowArchiving ?? false;
    this.allowMarkAsRead = options.allowMarkAsRead ?? false;
    this.resume = options.resume ?? true;
    this.delayBetweenBatchesMs = options.delayBetweenBatchesMs ?? 300;
    this.maxRpm = options.maxRpm;
    this.dataDir = options.dataDir ?? "data";
    this.store = options.store;
    this.maxConsecutiveErrors = options.maxConsecutiveErrors ?? 5;
    this.backoffOnErrorMs = options.backoffOnErrorMs ?? 30_000;
    this.singleInstanceLock = options.singleInstanceLock ?? true;
    this.eventSinks = options.eventSinks ?? [];

    if (options.schedule?.trim()) {
      const schedule = parseCronExpression(options.schedule);
      if (!schedule.nextAfter(new Date())) {
        throw new InvalidCronExpressionError(
          `Invalid cron expression "${schedule.expression}": it can never fire`,
        );
      }
      this.schedule = schedule;
    }

    this.lockPath = resolve(this.dataDir, "tenants", this.tenantId, "daemon.lock");
  }

  /**
   * Returns current snapshot of the daemon's lifecycle and operational metrics.
   */
  getStatus(): DaemonStatus {
    const now = Date.now();
    const startTime = this.startedAt ? new Date(this.startedAt).getTime() : now;
    return {
      state: this.state,
      tenantId: this.tenantId,
      dryRun: this.dryRun,
      intervalMs: this.intervalMs,
      schedule: this.schedule?.expression,
      iteration: this.iteration,
      totalRuns: this.totalRuns,
      successfulRuns: this.successfulRuns,
      failedRuns: this.failedRuns,
      consecutiveErrors: this.consecutiveErrors,
      startedAt: this.startedAt,
      lastRunAt: this.lastRunAt,
      lastRunDurationMs: this.lastRunDurationMs,
      lastRunProcessed: this.lastRunProcessed,
      nextRunAt: this.nextRunAt,
      lastError: this.lastError,
      activeRunId: this.activeRunId,
      uptimeMs: this.startedAt ? Math.max(0, now - startTime) : 0,
    };
  }

  /**
   * Starts the daemon polling loop. Returns a promise that resolves when the daemon
   * is stopped or finishes a single run (when once=true).
   */
  async start(once = false): Promise<void> {
    if (this.state === "running" || this.state === "sleeping") {
      // Already polling: join the running loop rather than starting a second one.
      if (this.runPromise) {
        return this.runPromise;
      }
      // A manual runOnce() owns the runner: starting a loop now would overlap it.
      throw new DaemonBusyError(
        `Cannot start daemon for tenant "${this.tenantId}" while a manual iteration is in flight.`,
      );
    }

    if (this.state === "stopping") {
      throw new DaemonBusyError(
        `Cannot start daemon for tenant "${this.tenantId}" while it is shutting down.`,
      );
    }

    if (this.singleInstanceLock) {
      this.acquireLock();
    }

    this.isStopping = false;
    this.startedAt = new Date().toISOString();

    this.runPromise = this.loop(once);
    return this.runPromise;
  }

  /**
   * Executes a single triage iteration immediately without entering a recurring loop.
   */
  async runOnce(): Promise<CleanupRunReport> {
    if (this.state === "running" || this.state === "sleeping" || this.state === "stopping") {
      throw new DaemonBusyError(
        `Cannot run a manual iteration for tenant "${this.tenantId}": daemon is ${this.state}.`,
      );
    }

    if (this.singleInstanceLock) {
      this.acquireLock();
    }

    const previousState = this.state;
    const run = this.executeIteration();
    this.inFlightRun = run;
    try {
      this.startedAt = this.startedAt ?? new Date().toISOString();
      return await run;
    } finally {
      if (this.inFlightRun === run) {
        this.inFlightRun = undefined;
      }
      if (this.singleInstanceLock) {
        this.releaseLock();
      }
      // Restore the pre-run state unless a concurrent stop() owns the transition.
      this.restoreStateIfRunning(previousState);
    }
  }

  /**
   * Signals the daemon to stop, cancels any sleeping wait, aborts active running tasks,
   * waits for the in-flight iteration (loop or manual `runOnce()`) to safely checkpoint,
   * and releases the single-instance lock.
   *
   * The wait is bounded by `timeoutMs`. If the iteration is still running when the
   * deadline passes, `stop()` resolves but the runner stays in `stopping` and keeps
   * the tenant lock until that iteration settles, so a replacement daemon cannot
   * start triaging the same tenant while aborted work is still writing checkpoints.
   */
  async stop(timeoutMs = 10_000): Promise<void> {
    if (this.state === "stopped") {
      return;
    }
    // A second stop() while draining joins the first instead of racing it.
    if (this.stopPromise) {
      return this.stopPromise;
    }

    this.stopPromise = this.stopInternal(timeoutMs).finally(() => {
      // Once fully stopped, allow a later stop() (after a restart) to drain again.
      if (this.state === "stopped") {
        this.stopPromise = undefined;
      }
    });
    return this.stopPromise;
  }

  private async stopInternal(timeoutMs: number): Promise<void> {
    this.isStopping = true;
    this.transitionState("stopping");

    // Wake up sleeping timer if any
    if (this.sleepTimeout) {
      clearTimeout(this.sleepTimeout);
      this.sleepTimeout = undefined;
    }
    if (this.sleepResolve) {
      this.sleepResolve();
      this.sleepResolve = undefined;
    }

    // Abort active batch execution cooperatively
    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }

    // Await in-flight work (polling loop and/or manual run) with a shared timeout.
    // allSettled keeps a rejecting manual run from surfacing out of stop().
    const pending: Promise<unknown>[] = [];
    if (this.runPromise) pending.push(this.runPromise);
    if (this.inFlightRun) pending.push(this.inFlightRun);

    if (!(await this.drainWithin(pending, timeoutMs))) {
      // The drain window closed first: keep the lock and the `stopping` state and
      // finish teardown when the abandoned iteration settles.
      void Promise.allSettled(pending).then(() => this.finishStopped());
      return;
    }

    this.finishStopped();
  }

  /**
   * Resolves `true` when every pending promise settled before `timeoutMs`, or
   * `false` when the deadline won. The timer is cleared so a fast drain does not
   * leave a handle keeping the process alive.
   */
  private async drainWithin(pending: Promise<unknown>[], timeoutMs: number): Promise<boolean> {
    if (pending.length === 0) return true;

    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
      timer.unref();
    });

    const drained = Promise.allSettled(pending).then(() => true);
    const settled = await Promise.race([drained, deadline]);
    if (timer) clearTimeout(timer);
    return settled;
  }

  /** Releases the lock and moves to `stopped`; idempotent with the loop's own cleanup. */
  private finishStopped(): void {
    if (this.singleInstanceLock) {
      this.releaseLock();
    }
    this.activeRunId = undefined;
    if (this.state !== "stopped") {
      this.transitionState("stopped");
    }
  }

  // ============================================================================
  // Private Loop & Execution Details
  // ============================================================================

  private async loop(once: boolean): Promise<void> {
    try {
      while (!this.isStopping) {
        let iterationError = false;
        try {
          await this.executeIteration();
        } catch (err) {
          iterationError = true;
          // executeIteration already updates error stats & callbacks
        }

        if (once || this.isStopping) {
          break;
        }

        // Determine sleep delay: interval or next cron occurrence, extended by error backoff.
        const sleepDelay = this.sleepDelayMs(iterationError);
        if (sleepDelay === undefined) {
          // Validated in the constructor; only reachable once the clock passes the horizon.
          this.lastError = `Cron expression "${this.schedule?.expression}" has no occurrence in the next five years; polling stopped.`;
          break;
        }

        const nextTime = new Date(Date.now() + sleepDelay).toISOString();
        this.nextRunAt = nextTime;
        this.transitionState("sleeping");

        await this.cancellableSleep(sleepDelay);

        this.nextRunAt = undefined;
      }
    } finally {
      if (this.singleInstanceLock) {
        this.releaseLock();
      }
      this.transitionState("stopped");
    }
  }

  private async executeIteration(): Promise<CleanupRunReport> {
    this.iteration++;
    this.totalRuns++;
    this.activeAbortController = new AbortController();
    const runId = `daemon-${this.tenantId}-${Date.now()}`;
    this.activeRunId = runId;

    this.transitionState("running");

    const startedTime = Date.now();
    this.lastRunAt = new Date(startedTime).toISOString();

    this.options.onRunStart?.({
      runId,
      iteration: this.iteration,
      startedAt: this.lastRunAt,
    });

    const cleanupOpts: InboxCleanupOptions = {
      runId,
      tenantId: this.tenantId,
      store: this.store,
      batchSize: this.batchSize,
      maxTotalMessages: this.maxTotalMessages,
      query: this.query,
      dryRun: this.dryRun,
      approvalHandler: this.approvalHandler,
      mutationBudget: this.mutationBudget,
      allowArchiving: this.allowArchiving,
      allowMarkAsRead: this.allowMarkAsRead,
      resumeFromCheckpoint: this.resume,
      delayBetweenBatchesMs: this.delayBetweenBatchesMs,
      maxRpm: this.maxRpm,
    };

    const runOpts: GmailRunOptions = { signal: this.activeAbortController.signal };
    if (this.eventSinks.length > 0) {
      runOpts.onAgentEvent = this.publishAgentEvent;
    }

    try {
      const report = await this.agent.cleanupInbox(cleanupOpts, runOpts);

      this.lastRunDurationMs = Date.now() - startedTime;
      this.lastRunProcessed = report.totalProcessed;
      this.activeRunId = undefined;

      if (report.ok) {
        this.successfulRuns++;
        this.consecutiveErrors = 0;
        this.lastError = undefined;
      } else {
        this.failedRuns++;
        this.consecutiveErrors++;
        this.lastError = report.error || "Run finished with failure";
      }

      this.options.onRunComplete?.(report, this.iteration);
      return report;
    } catch (err) {
      this.lastRunDurationMs = Date.now() - startedTime;
      this.failedRuns++;
      this.consecutiveErrors++;
      const errMsg = err instanceof Error ? err.message : String(err);
      this.lastError = errMsg;
      this.activeRunId = undefined;

      this.options.onError?.(err instanceof Error ? err : new Error(errMsg), this.iteration);
      throw err;
    } finally {
      this.activeAbortController = undefined;
    }
  }

  /** Fans one iteration event out to every configured sink, never throwing. */
  private readonly publishAgentEvent = (event: Parameters<AgentEventSink>[0]): void => {
    for (const sink of this.eventSinks) {
      try {
        sink(event);
      } catch {
        // Diagnostics only: one bad sink must not abort triage.
      }
    }
  };

  /**
   * Milliseconds to wait before the next iteration: the polling interval, or the
   * time until the next cron occurrence. Repeated failures push the wait out to
   * `backoffOnErrorMs` but never shorten it. Returns `undefined` when a cron
   * expression has no further occurrence, so the caller stops the loop.
   */
  private sleepDelayMs(iterationError: boolean): number | undefined {
    const backoff =
      iterationError && this.consecutiveErrors >= this.maxConsecutiveErrors
        ? this.backoffOnErrorMs
        : 0;

    if (!this.schedule) {
      return Math.max(1, this.intervalMs, backoff);
    }

    const next = this.schedule.nextAfter(new Date());
    if (!next) return undefined;
    return Math.max(1, next.getTime() - Date.now(), backoff);
  }

  /**
   * Sleeps for `ms`, in chunks so a cron occurrence more than ~24.8 days out does
   * not overflow `setTimeout` (which would fire immediately). `stop()` resolves
   * the current chunk; the `isStopping` check ends the wait.
   */
  private async cancellableSleep(ms: number): Promise<void> {
    let remaining = Math.max(0, ms);
    while (remaining > 0 && !this.isStopping) {
      const chunk = Math.min(remaining, DaemonRunner.MAX_TIMER_MS);
      await this.sleepOnce(chunk);
      remaining -= chunk;
    }
  }

  private sleepOnce(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.sleepResolve = resolve;
      this.sleepTimeout = setTimeout(() => {
        this.sleepTimeout = undefined;
        this.sleepResolve = undefined;
        resolve();
      }, ms);
    });
  }

  /**
   * Restores the state captured before a manual run, unless a concurrent stop()
   * already moved the daemon out of `running`. Read through a method so callers are
   * not narrowed by an earlier control-flow check.
   */
  private restoreStateIfRunning(previousState: DaemonState): void {
    if (this.currentState() === "running") {
      this.transitionState(previousState);
    }
  }

  private currentState(): DaemonState {
    return this.state;
  }

  private transitionState(newState: DaemonState): void {
    this.state = newState;
    this.options.onStatusChange?.(this.getStatus());
  }

  // ============================================================================
  // Lockfile Management
  // ============================================================================

  private acquireLock(): void {
    mkdirSync(dirname(this.lockPath), { recursive: true });

    if (existsSync(this.lockPath)) {
      try {
        const raw = readFileSync(this.lockPath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed.pid && typeof parsed.pid === "number") {
          try {
            process.kill(parsed.pid, 0);
            throw new DaemonLockError(
              `Daemon already active for tenant "${this.tenantId}" (PID ${parsed.pid}, started at ${parsed.startedAt}).`,
            );
          } catch (err) {
            if (err instanceof DaemonLockError) {
              throw err;
            }
            if ((err as NodeJS.ErrnoException).code === "ESRCH") {
              // Stale lock from a terminated process: drop it and take over.
              try {
                unlinkSync(this.lockPath);
              } catch {
                // Best-effort: a missing lock file is already the desired state.
              }
            }
          }
        }
      } catch (err) {
        if (err instanceof DaemonLockError) {
          throw err;
        }
        // Corrupt/unreadable lock file: replace it rather than wedging startup.
        try {
          unlinkSync(this.lockPath);
        } catch {
          // Best-effort, as above.
        }
      }
    }

    writeFileSync(
      this.lockPath,
      JSON.stringify(
        {
          pid: process.pid,
          startedAt: new Date().toISOString(),
          tenantId: this.tenantId,
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  private releaseLock(): void {
    try {
      if (existsSync(this.lockPath)) {
        unlinkSync(this.lockPath);
      }
    } catch {
      // Shutdown must not fail on an already-removed lock file.
    }
  }
}

/**
 * Factory helper to construct a new DaemonRunner.
 */
export function createDaemonRunner(
  agent: GmailAssistantAgent,
  options?: DaemonOptions,
): DaemonRunner {
  return new DaemonRunner(agent, options);
}
