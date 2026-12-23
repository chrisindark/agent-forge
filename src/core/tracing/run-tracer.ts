/**
 * RunTracer — Central owner and persistent store for agent run records (Milestone 3).
 *
 * Implements:
 * - Event-driven aggregation of RunEvents (run_started -> llm_call / tool_call -> run_finished).
 * - JSONL file persistence for eval replay, latency forensics, and audit logs.
 * - In-memory query indexing by runId, requestId (af-<uuid>), and exactHash.
 * - Model cost estimation and latency statistics.
 */
import { mkdir, appendFile, readFile, writeFile, rename, chmod } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import type { RunEvent } from "../types.js";
import { redactValue } from "../redact.js";
import type {
  RunRecord,
  LlmCallRecord,
  ToolCallRecord,
  RunTracerFilter,
  RunTracerStats,
} from "./types.js";
import { calculateModelCost, type ModelPricingRate } from "./cost-calculator.js";
import { parseCacheInfo } from "./correlation.js";

export interface RunTracerOptions {
  /**
   * Path to write JSONL run records. Defaults to "data/runs.jsonl".
   * Set to null to disable file persistence.
   */
  filePath?: string | null;
  /** Maximum number of records to retain in memory (default: 500). */
  maxInMemoryRecords?: number;
  /** Custom pricing overrides per model. */
  modelRates?: Record<string, ModelPricingRate>;
  /**
   * Called when JSONL persistence fails (defaults to `console.warn`).
   * Machine-mode callers that keep stderr as a strict NDJSON channel should
   * inject a handler that emits a structured event instead.
   */
  onWriteError?: (err: unknown) => void;
}

interface InFlightRun {
  runId: string;
  agent: string;
  startedAt: string;
  llmCalls: LlmCallRecord[];
  toolCalls: ToolCallRecord[];
  events: RunEvent[];
}

export class RunTracer {
  private readonly filePath: string | null;
  private readonly maxRecords: number;
  private readonly modelRates?: Record<string, ModelPricingRate>;
  private readonly onWriteError: (err: unknown) => void;

  private readonly recentRuns: RunRecord[] = [];
  private readonly runsById = new Map<string, RunRecord>();
  private readonly runsByRequestId = new Map<string, RunRecord>();
  private readonly runsByExactHash = new Map<string, RunRecord>();
  private readonly inFlight = new Map<string, InFlightRun>();
  private lastActiveRunId?: string;

  constructor(opts?: RunTracerOptions) {
    if (opts?.filePath === null) {
      this.filePath = null;
    } else {
      this.filePath = opts?.filePath ?? resolve(process.cwd(), "data/runs.jsonl");
    }
    this.maxRecords = Math.max(10, opts?.maxInMemoryRecords ?? 500);
    this.modelRates = opts?.modelRates;
    this.onWriteError =
      opts?.onWriteError ?? ((err) => console.warn("[RunTracer] Failed to write run record:", err));
  }

  /**
   * Returns an `onEvent` sink callback that feeds events into this tracer.
   */
  createSink(fallbackRunId?: string): (event: RunEvent) => void {
    return (event: RunEvent) => {
      this.handleEvent(event, fallbackRunId);
    };
  }

  /**
   * Ingests a single RunEvent into the appropriate in-flight run buffer.
   */
  handleEvent(event: RunEvent, fallbackRunId?: string): void {
    event = redactValue(event);
    if (event.type === "run_started") {
      this.lastActiveRunId = event.runId;
    }
    const runId =
      "runId" in event && event.runId
        ? event.runId
        : (this.lastActiveRunId ?? fallbackRunId ?? "unknown-run");

    switch (event.type) {
      case "run_started": {
        const inFlight: InFlightRun = {
          runId: event.runId,
          agent: event.agent || "default-agent",
          startedAt: event.startedAt || new Date().toISOString(),
          llmCalls: [],
          toolCalls: [],
          events: [event],
        };
        this.inFlight.set(event.runId, inFlight);
        break;
      }

      case "llm_call": {
        let current = this.inFlight.get(runId);
        if (!current) {
          current = {
            runId,
            agent: "agent",
            startedAt: new Date(Date.now() - event.latencyMs).toISOString(),
            llmCalls: [],
            toolCalls: [],
            events: [],
          };
          this.inFlight.set(runId, current);
        }
        current.events.push(event);

        const cacheSummary = parseCacheInfo(event.cacheInfo);
        const exactHash = cacheSummary?.exactHash;
        const estimatedCost = calculateModelCost(event.model, event.usage, this.modelRates);

        current.llmCalls.push({
          step: event.step,
          model: event.model,
          latencyMs: event.latencyMs,
          usage: event.usage,
          requestId: event.requestId,
          cacheInfo: cacheSummary,
          exactHash,
          estimatedCostUsd: estimatedCost,
        });
        break;
      }

      case "tool_call": {
        let current = this.inFlight.get(runId);
        if (!current) {
          current = {
            runId,
            agent: "agent",
            startedAt: new Date().toISOString(),
            llmCalls: [],
            toolCalls: [],
            events: [],
          };
          this.inFlight.set(runId, current);
        }
        current.events.push(event);
        current.toolCalls.push({
          step: event.step,
          name: event.name,
          ok: event.ok,
          durationMs: event.durationMs,
          error: event.error,
        });
        break;
      }

      case "run_finished": {
        const inFlight = this.inFlight.get(event.runId) ?? {
          runId: event.runId,
          agent: "agent",
          startedAt: new Date().toISOString(),
          llmCalls: [],
          toolCalls: [],
          events: [],
        };
        this.inFlight.delete(event.runId);
        inFlight.events.push(event);

        const finishedAt = new Date().toISOString();
        const startMs = new Date(inFlight.startedAt).getTime();
        const durationMs = Math.max(0, Date.now() - (isNaN(startMs) ? Date.now() : startMs));

        let totalCost = 0;
        for (const call of inFlight.llmCalls) {
          totalCost += call.estimatedCostUsd ?? 0;
        }

        const record: RunRecord = {
          runId: inFlight.runId,
          agent: inFlight.agent,
          startedAt: inFlight.startedAt,
          finishedAt,
          durationMs,
          ok: event.ok,
          steps: event.steps,
          usage: event.usage,
          estimatedCostUsd: Math.round(totalCost * 1_000_000) / 1_000_000,
          terminationReason: event.terminationReason,
          error: event.error,
          llmCalls: inFlight.llmCalls,
          toolCalls: inFlight.toolCalls,
          events: inFlight.events,
        };

        // Persist synchronously into memory and queue async file append
        this.recordRun(record).catch((err) => {
          this.onWriteError(err);
        });
        break;
      }
    }
  }

  /**
   * Persists a completed RunRecord into memory and JSONL storage.
   */
  async recordRun(record: RunRecord): Promise<void> {
    const safeRecord = redactValue(record);
    // 1. Add to in-memory buffers
    this.runsById.set(safeRecord.runId, safeRecord);
    this.recentRuns.unshift(safeRecord);

    for (const call of safeRecord.llmCalls) {
      if (call.requestId) this.runsByRequestId.set(call.requestId, safeRecord);
      const hash = call.exactHash ?? call.cacheInfo?.exactHash;
      if (hash) this.runsByExactHash.set(hash, safeRecord);
    }

    // Trim ring buffer if exceeds maxRecords
    while (this.recentRuns.length > this.maxRecords) {
      const evicted = this.recentRuns.pop();
      if (evicted) {
        this.runsById.delete(evicted.runId);
        for (const call of evicted.llmCalls) {
          if (call.requestId) this.runsByRequestId.delete(call.requestId);
          const hash = call.exactHash ?? call.cacheInfo?.exactHash;
          if (hash) this.runsByExactHash.delete(hash);
        }
      }
    }

    // 2. Persist to JSONL file if enabled
    if (this.filePath) {
      try {
        const dir = dirname(this.filePath);
        if (!existsSync(dir)) {
          await mkdir(dir, { recursive: true });
        }
        const line = JSON.stringify(safeRecord) + "\n";
        await appendFile(this.filePath, line, { encoding: "utf8", mode: 0o600 });
      } catch (err) {
        // File persistence failure should not break in-memory tracing
        this.onWriteError(err);
      }
    }
  }

  /**
   * Queries recorded runs with optional filtering.
   */
  async listRuns(filter?: RunTracerFilter): Promise<RunRecord[]> {
    let results = [...this.recentRuns];

    if (filter?.agent) {
      const q = filter.agent.toLowerCase();
      results = results.filter((r) => r.agent.toLowerCase().includes(q));
    }

    if (filter?.status) {
      const targetOk = filter.status === "ok";
      results = results.filter((r) => r.ok === targetOk);
    }

    if (filter?.minDurationMs !== undefined) {
      const min = filter.minDurationMs;
      results = results.filter((r) => r.durationMs >= min);
    }

    const offset = filter?.offset ?? 0;
    const limit = filter?.limit ?? 50;
    return results.slice(offset, offset + limit);
  }

  /**
   * Retrieves a run record by its runId.
   */
  async getRun(runId: string): Promise<RunRecord | null> {
    return this.runsById.get(runId) ?? null;
  }

  /**
   * Correlates a request ID (`af-<uuid>`) to its parent RunRecord.
   */
  async findRunByRequestId(requestId: string): Promise<RunRecord | null> {
    return this.runsByRequestId.get(requestId) ?? null;
  }

  /**
   * Correlates a gateway prompt exact_hash to its parent RunRecord.
   */
  async findRunByExactHash(hash: string): Promise<RunRecord | null> {
    return this.runsByExactHash.get(hash) ?? null;
  }

  /**
   * Computes aggregate summary statistics over recent runs.
   */
  async getStats(timeRangeMs?: number): Promise<RunTracerStats> {
    const now = Date.now();
    const records = timeRangeMs
      ? this.recentRuns.filter((r) => {
          const t = new Date(r.startedAt).getTime();
          return !isNaN(t) && now - t <= timeRangeMs;
        })
      : this.recentRuns;

    let successful = 0;
    let failed = 0;
    let totalTokens = 0;
    let totalCost = 0;
    let totalLatency = 0;
    const byAgent: Record<string, number> = {};

    for (const r of records) {
      if (r.ok) successful++;
      else failed++;

      totalTokens += r.usage?.total_tokens ?? 0;
      totalCost += r.estimatedCostUsd ?? 0;
      totalLatency += r.durationMs;

      const agentKey = r.agent || "unknown";
      byAgent[agentKey] = (byAgent[agentKey] ?? 0) + 1;
    }

    const totalRuns = records.length;
    const avgLatency = totalRuns > 0 ? Math.round(totalLatency / totalRuns) : 0;

    return {
      totalRuns,
      successfulRuns: successful,
      failedRuns: failed,
      totalTokens,
      totalCostUsd: Math.round(totalCost * 1_000_000) / 1_000_000,
      averageLatencyMs: avgLatency,
      runsByAgent: byAgent,
    };
  }

  /**
   * Loads historical run records from a JSONL file into the in-memory index.
   */
  async loadFromFile(customPath?: string): Promise<number> {
    const targetPath = customPath ?? this.filePath;
    if (!targetPath || !existsSync(targetPath)) return 0;

    const content = await readFile(targetPath, "utf8");
    const lines = content.split("\n").filter((l) => l.trim().length > 0);
    let loaded = 0;

    for (const line of lines) {
      try {
        const record = JSON.parse(line) as RunRecord;
        if (record && record.runId) {
          this.runsById.set(record.runId, record);
          this.recentRuns.push(record);
          for (const call of record.llmCalls ?? []) {
            if (call.requestId) this.runsByRequestId.set(call.requestId, record);
            const hash = call.exactHash ?? call.cacheInfo?.exactHash;
            if (hash) this.runsByExactHash.set(hash, record);
          }
          loaded++;
        }
      } catch {
        // Skip malformed lines
      }
    }

    // Sort recent runs by startedAt descending
    this.recentRuns.sort((a, b) => {
      const ta = new Date(a.startedAt).getTime();
      const tb = new Date(b.startedAt).getTime();
      return tb - ta;
    });

    return loaded;
  }

  /**
   * Retention: removes runs whose `startedAt` predates the ISO cutoff from
   * memory and rewrites the JSONL file (atomic, 0600) without them.
   */
  async pruneOlderThan(olderThanIso: string): Promise<number> {
    const cutoffMs = new Date(olderThanIso).getTime();
    if (Number.isNaN(cutoffMs)) return 0;

    const isOld = (startedAt: string | undefined): boolean => {
      if (!startedAt) return false;
      const t = new Date(startedAt).getTime();
      return !Number.isNaN(t) && t < cutoffMs;
    };

    let removed = 0;
    const kept = this.recentRuns.filter((run) => {
      const old = isOld(run.startedAt);
      if (old) removed++;
      return !old;
    });
    this.recentRuns.length = 0;
    this.recentRuns.push(...kept);
    this.runsById.clear();
    this.runsByRequestId.clear();
    this.runsByExactHash.clear();
    for (const record of kept) {
      this.runsById.set(record.runId, record);
      for (const call of record.llmCalls) {
        if (call.requestId) this.runsByRequestId.set(call.requestId, record);
        const hash = call.exactHash ?? call.cacheInfo?.exactHash;
        if (hash) this.runsByExactHash.set(hash, record);
      }
    }

    if (this.filePath && existsSync(this.filePath)) {
      try {
        const content = await readFile(this.filePath, "utf8");
        const lines = content.split("\n").filter((l) => l.trim().length > 0);
        const keptLines: string[] = [];
        let fileRemoved = 0;
        for (const line of lines) {
          try {
            const record = JSON.parse(line) as RunRecord;
            if (isOld(record?.startedAt)) {
              fileRemoved++;
              continue;
            }
            keptLines.push(line);
          } catch {
            // Keep malformed lines untouched rather than silently discarding.
            keptLines.push(line);
          }
        }
        if (fileRemoved > 0) {
          const tmpPath = `${this.filePath}.${process.pid}.tmp`;
          await writeFile(tmpPath, keptLines.length > 0 ? `${keptLines.join("\n")}\n` : "", {
            encoding: "utf8",
            mode: 0o600,
          });
          try {
            await chmod(tmpPath, 0o600);
          } catch {
            // Best-effort permission tightening.
          }
          await rename(tmpPath, this.filePath);
        }
        removed = Math.max(removed, fileRemoved);
      } catch (err) {
        this.onWriteError(err);
      }
    }

    return removed;
  }

  /**
   * Clears in-memory buffers (useful in test teardown).
   */
  clearInMemory(): void {
    this.recentRuns.length = 0;
    this.runsById.clear();
    this.runsByRequestId.clear();
    this.runsByExactHash.clear();
    this.inFlight.clear();
  }
}
