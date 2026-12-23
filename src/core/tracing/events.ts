/**
 * AgentEvent envelope + EventPublisher — the structured event stream for runs.
 *
 * Every run publishes ONE ordered stream of envelope events instead of ad hoc
 * log strings:
 *
 *   eventId = `${runId}:${seq}`   deterministic, idempotent dedupe key
 *   seq     — monotonic per publisher (one run), detects gaps/reordering
 *   ts      — ISO timestamp at publication time
 *
 * Core `RunEvent`s from the agent loop are bridged through `forwardRunEvent`
 * (mapped to namespaced types like "run.started" / "llm.call"), while domain
 * layers emit their own events ("batch.started", "rate_limit.backoff", ...).
 * Sinks are best effort: a throwing sink is skipped, never fatal to the run
 * (same posture as ADR 0003 for tool outcomes).
 */
import type { RunEvent } from "../types.js";
import { redactValue } from "../redact.js";

export type AgentEventLevel = "debug" | "info" | "warn" | "error";

export type AgentEventSource = "core" | "gmail" | "studio";

export interface AgentEvent {
  /** Deterministic id `${runId}:${seq}` — safe dedupe key for sinks/stores. */
  eventId: string;
  runId: string;
  /** Correlation id of the enclosing run, when this run is nested. */
  parentRunId?: string;
  /** Monotonic sequence within this publisher (one run). */
  seq: number;
  ts: string;
  level: AgentEventLevel;
  source: AgentEventSource;
  /** Namespaced event type, e.g. "run.started", "llm.call", "batch.completed". */
  type: string;
  agent?: string;
  tenantId?: string;
  data: Record<string, unknown>;
}

export type AgentEventSink = (event: AgentEvent) => void;

export interface EventPublisherOptions {
  runId: string;
  parentRunId?: string;
  source?: AgentEventSource;
  agent?: string;
  tenantId?: string;
  sinks?: AgentEventSink[];
}

/** Describes how a core RunEvent maps onto the envelope (type/level/data). */
export interface RunEventDescription {
  type: string;
  level: AgentEventLevel;
  data: Record<string, unknown>;
}

/**
 * Cache-info fields that are safe to expose in events. Everything else —
 * notably `intent`/`query` (full prompt text) and `raw` — is dropped, because
 * prompts contain untrusted email content and the invariant is that email
 * content never enters the event stream (only the final report).
 */
const SAFE_CACHE_INFO_KEYS = [
  "source",
  "cacheHit",
  "cache_hit",
  "matched",
  "score",
  "exactHash",
  "exact_hash",
] as const;

function sanitizeCacheInfo(info: unknown): Record<string, unknown> | undefined {
  if (info === null || typeof info !== "object") return undefined;
  const input = info as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  for (const key of SAFE_CACHE_INFO_KEYS) {
    if (input[key] !== undefined) safe[key] = input[key];
  }
  if (input.latencyBreakdown !== undefined) {
    safe.latencyBreakdown = input.latencyBreakdown;
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

/**
 * Pure mapper from a core agent-loop `RunEvent` to its envelope description.
 * Levels: tool failures are `warn` (they never abort the run), failed runs
 * are `error`; everything else is `info`.
 */
export function describeRunEvent(event: RunEvent): RunEventDescription {
  switch (event.type) {
    case "run_started":
      return {
        type: "run.started",
        level: "info",
        data: { agent: event.agent, startedAt: event.startedAt },
      };
    case "llm_call": {
      const cacheInfo = sanitizeCacheInfo(event.cacheInfo);
      return {
        type: "llm.call",
        level: "info",
        data: {
          step: event.step,
          model: event.model,
          latencyMs: event.latencyMs,
          usage: event.usage,
          requestId: event.requestId,
          ...(cacheInfo !== undefined ? { cacheInfo } : {}),
        },
      };
    }
    case "tool_call":
      return {
        type: "tool.call",
        level: event.ok ? "info" : "warn",
        data: {
          step: event.step,
          name: event.name,
          ok: event.ok,
          durationMs: event.durationMs,
          ...(event.error ? { error: event.error } : {}),
        },
      };
    case "approval_requested":
      return {
        type: "approval.requested",
        level: "info",
        data: {
          step: event.step,
          toolName: event.toolName,
          callId: event.callId,
          arguments: event.arguments as Record<string, unknown>,
        },
      };
    case "approval_decision":
      return {
        type: "approval.decision",
        level: event.approved ? "info" : "warn",
        data: {
          step: event.step,
          toolName: event.toolName,
          callId: event.callId,
          approved: event.approved,
          ...(event.reason ? { reason: event.reason } : {}),
        },
      };
    case "run_finished":
      return {
        type: "run.finished",
        level: event.ok ? "info" : "error",
        data: {
          ok: event.ok,
          steps: event.steps,
          usage: event.usage,
          ...(event.terminationReason ? { terminationReason: event.terminationReason } : {}),
          ...(event.error ? { error: event.error } : {}),
        },
      };
  }
}

/**
 * Fans envelope events out to one or more sinks. Never throws: a failing
 * sink is skipped, never fatal to the run (diagnostics only).
 */
export class EventPublisher {
  readonly runId: string;
  readonly parentRunId?: string;
  readonly source: AgentEventSource;
  readonly agent?: string;
  readonly tenantId?: string;

  private nextSeq = 0;
  private readonly startedAtMs = Date.now();
  private readonly sinks: readonly AgentEventSink[];
  private heartbeatTimer?: NodeJS.Timeout;

  constructor(opts: EventPublisherOptions) {
    if (!opts.runId) {
      throw new Error("EventPublisher requires a non-empty runId");
    }
    this.runId = opts.runId;
    this.parentRunId = opts.parentRunId;
    this.source = opts.source ?? "core";
    this.agent = opts.agent;
    this.tenantId = opts.tenantId;
    this.sinks = opts.sinks ?? [];
  }

  /**
   * Emits a `run.heartbeat` event every `intervalMs` while the run is in
   * flight, so consumers (Studio SSE, persisted history) can tell a live run
   * from a stalled one. The timer auto-stops when a terminal `run.finished`
   * event is emitted and never keeps the process alive on its own. Call
   * `stopHeartbeat` to cancel manually; `intervalMs <= 0` disables.
   */
  startHeartbeat(intervalMs: number, getData?: () => Record<string, unknown>): void {
    if (intervalMs <= 0) return;
    this.stopHeartbeat();
    const timer = setInterval(() => {
      this.info("run.heartbeat", {
        elapsedMs: Date.now() - this.startedAtMs,
        ...(getData?.() ?? {}),
      });
    }, intervalMs);
    timer.unref?.();
    this.heartbeatTimer = timer;
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  /** Builds an envelope event, fans it out to every sink, and returns it. */
  emit(type: string, level: AgentEventLevel, data?: Record<string, unknown>): AgentEvent {
    return this.dispatch({
      runId: this.runId,
      type,
      level,
      data: data ?? {},
    });
  }

  debug(type: string, data?: Record<string, unknown>): AgentEvent {
    return this.emit(type, "debug", data);
  }

  info(type: string, data?: Record<string, unknown>): AgentEvent {
    return this.emit(type, "info", data);
  }

  warn(type: string, data?: Record<string, unknown>): AgentEvent {
    return this.emit(type, "warn", data);
  }

  error(type: string, data?: Record<string, unknown>): AgentEvent {
    return this.emit(type, "error", data);
  }

  /**
   * Bridges a core agent-loop `RunEvent` into the envelope stream. The
   * event's own `runId` is preserved (nested child runs keep their id);
   * `seq` stays monotonic for this publisher.
   */
  forwardRunEvent(event: RunEvent): AgentEvent {
    const described = describeRunEvent(event);
    return this.dispatch({
      runId: event.runId ?? this.runId,
      type: described.type,
      level: described.level,
      data: described.data,
    });
  }

  private dispatch(input: {
    runId: string;
    type: string;
    level: AgentEventLevel;
    data: Record<string, unknown>;
  }): AgentEvent {
    const seq = this.nextSeq++;
    const event: AgentEvent = {
      eventId: `${input.runId}:${seq}`,
      runId: input.runId,
      parentRunId: this.parentRunId,
      seq,
      ts: new Date().toISOString(),
      level: input.level,
      source: this.source,
      type: input.type,
      agent: this.agent,
      tenantId: this.tenantId,
      data: redactValue(input.data),
    };

    for (const sink of this.sinks) {
      try {
        sink(event);
      } catch {
        // Sink failures are diagnostics-only; never fatal to the run.
      }
    }

    // The run is over — no more heartbeats should be emitted for it.
    if (input.type === "run.finished") {
      this.stopHeartbeat();
    }
    return event;
  }
}

/**
 * NDJSON sink writing one envelope event per stderr line. Use for CLI
 * subprocess contracts: stdout stays reserved for the final response.
 */
export function stderrNdjsonSink(): AgentEventSink {
  return (event) => {
    process.stderr.write(`${JSON.stringify(event)}\n`);
  };
}

/**
 * In-memory sink for tests and inspection: returns the sink plus the array
 * it appends to.
 */
export function bufferSink(): { sink: AgentEventSink; events: AgentEvent[] } {
  const events: AgentEvent[] = [];
  return {
    sink: (event) => {
      events.push(event);
    },
    events,
  };
}
