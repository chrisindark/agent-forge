/**
 * Hermetic tests for the AgentEvent envelope + EventPublisher (slices 1–3).
 * No network I/O: sinks are in-memory or spied stderr.
 */
import { describe, expect, it, vi } from "vitest";
import {
  EventPublisher,
  bufferSink,
  describeRunEvent,
  stderrNdjsonSink,
  type AgentEvent,
} from "../src/core/tracing/events.js";
import type { RunEvent, TokenUsage } from "../src/core/types.js";

const usage: TokenUsage = {
  prompt_tokens: 10,
  completion_tokens: 5,
  total_tokens: 15,
};

describe("EventPublisher envelope", () => {
  it("emits events with monotonic seq, deterministic ids, and full envelope fields", () => {
    const { sink, events } = bufferSink();
    const publisher = new EventPublisher({
      runId: "run-1",
      parentRunId: "parent-1",
      source: "gmail",
      agent: "gmail-assistant",
      tenantId: "personal",
      sinks: [sink],
    });

    publisher.info("batch.started", { batchNumber: 1 });
    publisher.warn("rate_limit.backoff", { attempt: 1 });

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      eventId: "run-1:0",
      runId: "run-1",
      parentRunId: "parent-1",
      seq: 0,
      level: "info",
      source: "gmail",
      type: "batch.started",
      agent: "gmail-assistant",
      tenantId: "personal",
      data: { batchNumber: 1 },
    });
    expect(events[1]!.eventId).toBe("run-1:1");
    expect(events[1]!.seq).toBe(1);
    // ts is a parseable ISO timestamp
    expect(Number.isNaN(new Date(events[0]!.ts).getTime())).toBe(false);
  });

  it("defaults source to core and data to an empty object", () => {
    const { sink, events } = bufferSink();
    const publisher = new EventPublisher({ runId: "run-2", sinks: [sink] });
    publisher.debug("checkpoint.saved");

    expect(events[0]).toMatchObject({
      source: "core",
      data: {},
      level: "debug",
      type: "checkpoint.saved",
    });
    expect(events[0]!.parentRunId).toBeUndefined();
    expect(events[0]!.tenantId).toBeUndefined();
  });

  it("rejects an empty runId", () => {
    expect(() => new EventPublisher({ runId: "" })).toThrow(/runId/);
  });
});

describe("EventPublisher sink fan-out", () => {
  it("never throws when a sink fails and other sinks still receive events", () => {
    const { sink, events } = bufferSink();
    const failing = vi.fn(() => {
      throw new Error("sink boom");
    });
    const publisher = new EventPublisher({
      runId: "run-3",
      sinks: [failing, sink],
    });

    expect(() => publisher.info("run.started")).not.toThrow();
    expect(failing).toHaveBeenCalledOnce();
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("run.started");
  });

  it("fan-out works with zero sinks (no-op)", () => {
    const publisher = new EventPublisher({ runId: "run-4" });
    expect(() => publisher.info("run.started")).not.toThrow();
  });
});

describe("describeRunEvent mapping", () => {
  it("maps run_started to run.started (info)", () => {
    const described = describeRunEvent({
      type: "run_started",
      runId: "r",
      agent: "gmail-assistant",
      startedAt: "2026-11-13T00:00:00.000Z",
    });
    expect(described).toEqual({
      type: "run.started",
      level: "info",
      data: { agent: "gmail-assistant", startedAt: "2026-11-13T00:00:00.000Z" },
    });
  });

  it("maps llm_call to llm.call (info) with sanitized cacheInfo", () => {
    const described = describeRunEvent({
      type: "llm_call",
      runId: "r",
      step: 2,
      model: "qwen3:8b",
      latencyMs: 120,
      usage,
      requestId: "af-1",
      cacheInfo: {
        exactHash: "hash-1",
        score: 0.87,
        source: "exact",
        latencyBreakdown: { provider_ms: 100 },
        // Untrusted/prompt-bearing fields must be dropped
        intent: "model:qwen3:8b|user: Classify ... Snippet: SECRET EMAIL BODY",
        query: "SECRET EMAIL BODY",
        raw: { prompt: "SECRET EMAIL BODY" },
      },
    });
    expect(described.type).toBe("llm.call");
    expect(described.level).toBe("info");
    expect(described.data).toEqual({
      step: 2,
      model: "qwen3:8b",
      latencyMs: 120,
      usage,
      requestId: "af-1",
      cacheInfo: {
        exactHash: "hash-1",
        score: 0.87,
        source: "exact",
        latencyBreakdown: { provider_ms: 100 },
      },
    });
    expect(JSON.stringify(described.data)).not.toContain("SECRET EMAIL BODY");
  });

  it("drops cacheInfo entirely when it holds only unsafe fields", () => {
    const described = describeRunEvent({
      type: "llm_call",
      runId: "r",
      step: 1,
      model: "m",
      latencyMs: 10,
      usage,
      requestId: "af-2",
      cacheInfo: { intent: "SECRET PROMPT", query: "SECRET PROMPT" },
    });
    expect(described.data.cacheInfo).toBeUndefined();
  });

  it("maps tool_call to tool.call, warn on failure", () => {
    const okEvent: RunEvent = {
      type: "tool_call",
      runId: "r",
      step: 1,
      name: "list_emails",
      ok: true,
      durationMs: 40,
    };
    const failedEvent: RunEvent = {
      type: "tool_call",
      runId: "r",
      step: 1,
      name: "list_emails",
      ok: false,
      durationMs: 40,
      error: "timeout: aborted",
    };
    expect(describeRunEvent(okEvent).level).toBe("info");
    expect(describeRunEvent(okEvent).type).toBe("tool.call");
    expect(describeRunEvent(failedEvent).level).toBe("warn");
    expect(describeRunEvent(failedEvent).data.error).toBe("timeout: aborted");
  });

  it("maps run_finished to run.finished, error level on failure", () => {
    const okEvent: RunEvent = {
      type: "run_finished",
      runId: "r",
      ok: true,
      steps: 3,
      usage,
    };
    const failedEvent: RunEvent = {
      type: "run_finished",
      runId: "r",
      ok: false,
      steps: 1,
      usage,
      error: "Token budget exceeded",
    };
    expect(describeRunEvent(okEvent).level).toBe("info");
    expect(describeRunEvent(failedEvent).level).toBe("error");
    expect(describeRunEvent(failedEvent).data.error).toBe("Token budget exceeded");
  });
});

describe("EventPublisher.forwardRunEvent", () => {
  it("bridges core RunEvents preserving the event's own (nested) runId", () => {
    const { sink, events } = bufferSink();
    const publisher = new EventPublisher({
      runId: "cleanup-1",
      source: "gmail",
      sinks: [sink],
    });

    const bridged = publisher.forwardRunEvent({
      type: "llm_call",
      runId: "cleanup-1:batch-1",
      step: 1,
      model: "qwen3:8b",
      latencyMs: 100,
      usage,
      requestId: "af-2",
    });

    expect(bridged.runId).toBe("cleanup-1:batch-1");
    expect(bridged.eventId).toBe("cleanup-1:batch-1:0");
    expect(bridged.parentRunId).toBeUndefined();
    expect(bridged.source).toBe("gmail");
    expect(bridged.type).toBe("llm.call");
    expect(events).toHaveLength(1);
  });

  it("propagates parentRunId and keeps seq monotonic across bridged + emitted events", () => {
    const { sink, events } = bufferSink();
    const publisher = new EventPublisher({
      runId: "cleanup-2",
      parentRunId: "studio-run-1",
      sinks: [sink],
    });

    publisher.info("batch.started", { batchNumber: 1 });
    publisher.forwardRunEvent({
      type: "run_started",
      runId: "cleanup-2:batch-1",
      agent: "gmail-assistant",
      startedAt: "2026-11-13T00:00:00.000Z",
    });
    publisher.info("batch.completed", { batchNumber: 1 });

    expect(events.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(events.every((e) => e.parentRunId === "studio-run-1")).toBe(true);
    expect(events[1]!.runId).toBe("cleanup-2:batch-1");
    expect(events[0]!.runId).toBe("cleanup-2");
  });

  it("falls back to the publisher runId when the RunEvent has none", () => {
    const { sink, events } = bufferSink();
    const publisher = new EventPublisher({ runId: "run-5", sinks: [sink] });
    const bridged = publisher.forwardRunEvent({
      type: "run_finished",
      runId: "run-5",
      ok: true,
      steps: 1,
      usage,
    });
    expect(bridged.runId).toBe("run-5");
    expect(events).toHaveLength(1);
  });
});

describe("EventPublisher.heartbeat", () => {
  it("emits run.heartbeat on the interval and auto-stops at run.finished", () => {
    vi.useFakeTimers();
    try {
      const { sink, events } = bufferSink();
      const publisher = new EventPublisher({ runId: "hb-1", sinks: [sink] });
      publisher.startHeartbeat(100, () => ({ totalScanned: 3 }));

      vi.advanceTimersByTime(250);
      const heartbeats = events.filter((e) => e.type === "run.heartbeat");
      expect(heartbeats.length).toBe(2);
      expect(heartbeats[0]).toMatchObject({
        level: "info",
        runId: "hb-1",
        data: { elapsedMs: expect.any(Number), totalScanned: 3 },
      });
      // Heartbeats get their own seq in the same monotonic stream
      expect(heartbeats.map((e) => e.seq)).toEqual([0, 1]);

      // Terminal event stops the heartbeat timer automatically
      publisher.info("run.finished", { ok: true });
      const afterFinish = events.length;
      vi.advanceTimersByTime(1000);
      expect(events.filter((e) => e.type === "run.heartbeat").length).toBe(2);
      expect(events.length).toBe(afterFinish);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stopHeartbeat cancels manually and interval <= 0 is a no-op", () => {
    vi.useFakeTimers();
    try {
      const { sink, events } = bufferSink();
      const publisher = new EventPublisher({ runId: "hb-2", sinks: [sink] });

      publisher.startHeartbeat(0);
      vi.advanceTimersByTime(1000);
      expect(events.filter((e) => e.type === "run.heartbeat")).toHaveLength(0);

      publisher.startHeartbeat(50);
      vi.advanceTimersByTime(60);
      expect(events.filter((e) => e.type === "run.heartbeat")).toHaveLength(1);

      publisher.stopHeartbeat();
      vi.advanceTimersByTime(1000);
      expect(events.filter((e) => e.type === "run.heartbeat")).toHaveLength(1);

      // Restarting replaces the previous timer instead of doubling up
      publisher.startHeartbeat(50);
      publisher.startHeartbeat(50);
      vi.advanceTimersByTime(60);
      expect(events.filter((e) => e.type === "run.heartbeat")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("stderrNdjsonSink", () => {
  it("writes exactly one NDJSON line per event to stderr", () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const publisher = new EventPublisher({ runId: "run-6", source: "gmail" });
      const event: AgentEvent = publisher.info("batch.started", { batchNumber: 1 });
      stderrNdjsonSink()(event);

      expect(spy).toHaveBeenCalledOnce();
      const [chunk] = spy.mock.calls[0]!;
      const parsed = JSON.parse(String(chunk).trim()) as AgentEvent;
      expect(parsed).toMatchObject({
        eventId: "run-6:0",
        type: "batch.started",
        source: "gmail",
      });
    } finally {
      spy.mockRestore();
    }
  });
});
