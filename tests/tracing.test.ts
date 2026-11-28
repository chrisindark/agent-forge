import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { unlinkSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { RunTracer } from "../src/core/tracing/run-tracer.js";
import { calculateModelCost } from "../src/core/tracing/cost-calculator.js";
import {
  parseCacheInfo,
  extractRunCorrelation,
  lookupGatewayTraceByHash,
} from "../src/core/tracing/correlation.js";
import type { RunEvent, RunRecord } from "../src/index.js";
import { ToolRegistry } from "../src/core/tools/registry.js";
import { ToolExecutor } from "../src/core/tools/executor.js";
import { runAgent } from "../src/core/agent-loop.js";
import { z } from "zod";

describe("Milestone 3 (M3) — Run Tracing, Correlation & Observability", () => {
  const testJsonlPath = resolve(process.cwd(), "tests/fixtures/test-runs.jsonl");

  beforeEach(() => {
    if (existsSync(testJsonlPath)) unlinkSync(testJsonlPath);
  });

  afterEach(() => {
    if (existsSync(testJsonlPath)) unlinkSync(testJsonlPath);
  });

  describe("Cost Calculator", () => {
    it("computes cost for known models based on token usage", () => {
      // 1M prompt tokens ($0.15) + 1M completion tokens ($0.60) = $0.75
      const cost = calculateModelCost("openai/gpt-oss-20b", {
        prompt_tokens: 1_000_000,
        completion_tokens: 1_000_000,
        total_tokens: 2_000_000,
      });
      expect(cost).toBe(0.75);
    });

    it("evaluates local and Ollama models as zero cost ($0.00)", () => {
      const cost1 = calculateModelCost("ollama/qwen3:8b", {
        prompt_tokens: 50_000,
        completion_tokens: 5_000,
        total_tokens: 55_000,
      });
      expect(cost1).toBe(0);

      const cost2 = calculateModelCost("qwen2.5-coder", {
        prompt_tokens: 20_000,
        completion_tokens: 2_000,
        total_tokens: 22_000,
      });
      expect(cost2).toBe(0);
    });

    it("supports custom model pricing overrides", () => {
      const customRates = {
        "custom-llm": { promptPerMillion: 2.0, completionPerMillion: 4.0 },
      };
      const cost = calculateModelCost(
        "custom-llm",
        {
          prompt_tokens: 500_000,
          completion_tokens: 250_000,
          total_tokens: 750_000,
        },
        customRates,
      );
      // 0.5 * 2.0 + 0.25 * 4.0 = 1.0 + 1.0 = 2.0
      expect(cost).toBe(2.0);
    });

    it("returns 0 for zero or empty token usage", () => {
      expect(
        calculateModelCost("openai/gpt-oss-20b", {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
        }),
      ).toBe(0);
    });
  });

  describe("Cache Info & Trace Correlation", () => {
    it("parses cacheInfo fields safely from gateway responses", () => {
      const parsed = parseCacheInfo({
        source: "exact",
        cache_hit: true,
        score: 1.0,
        exact_hash: "hash-abc-123",
        intent: "diagnostics",
        latency_breakdown: { redis_ms: 2.5 },
      });

      expect(parsed).toEqual({
        source: "exact",
        cacheHit: true,
        score: 1.0,
        exactHash: "hash-abc-123",
        intent: "diagnostics",
        latencyBreakdown: { redis_ms: 2.5 },
        raw: expect.any(Object),
      });
    });

    it("returns undefined when cacheInfo is null or non-object", () => {
      expect(parseCacheInfo(null)).toBeUndefined();
      expect(parseCacheInfo("string-info")).toBeUndefined();
    });

    it("extracts correlation tokens (runId, requestIds, exactHashes) from RunRecord", () => {
      const mockRun: RunRecord = {
        runId: "run-999",
        agent: "echo-ops",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 450,
        ok: true,
        steps: 2,
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        estimatedCostUsd: 0.0001,
        llmCalls: [
          {
            step: 1,
            model: "openai/gpt-oss-20b",
            latencyMs: 200,
            usage: { prompt_tokens: 50, completion_tokens: 25, total_tokens: 75 },
            requestId: "af-req-1",
            exactHash: "hash-step-1",
          },
          {
            step: 2,
            model: "openai/gpt-oss-20b",
            latencyMs: 150,
            usage: { prompt_tokens: 50, completion_tokens: 25, total_tokens: 75 },
            requestId: "af-req-2",
            cacheInfo: { exactHash: "hash-step-2" },
          },
        ],
        toolCalls: [],
        events: [],
      };

      const correlation = extractRunCorrelation(mockRun);
      expect(correlation.runId).toBe("run-999");
      expect(correlation.requestIds).toEqual(["af-req-1", "af-req-2"]);
      expect(correlation.exactHashes).toEqual(["hash-step-1", "hash-step-2"]);
      expect(correlation.stepRequestMap).toEqual({ 1: "af-req-1", 2: "af-req-2" });
      expect(correlation.stepHashMap).toEqual({ 1: "hash-step-1", 2: "hash-step-2" });
    });

    it("delegates lookupGatewayTraceByHash to gatewayClient.get", async () => {
      const calls: string[] = [];
      const fakeGateway: any = {
        get: async (path: string) => {
          calls.push(path);
          return { id: "trace-row-1", hash: "hash-abc" };
        },
      };

      const res = await lookupGatewayTraceByHash(fakeGateway, "hash-abc");
      expect(res).toEqual({ id: "trace-row-1", hash: "hash-abc" });
      expect(calls).toEqual(["/api/v1/gateway-requests/by-hash/hash-abc"]);
    });
  });

  describe("RunTracer Event Ingestion & Querying", () => {
    it("accumulates RunEvents and persists a complete RunRecord", async () => {
      const tracer = new RunTracer({ filePath: null }); // In-memory only for this test
      const sink = tracer.createSink("run-101");

      sink({
        type: "run_started",
        runId: "run-101",
        agent: "gmail-assistant",
        startedAt: new Date(Date.now() - 500).toISOString(),
      });

      sink({
        type: "llm_call",
        step: 1,
        model: "openai/gpt-oss-20b",
        latencyMs: 320,
        usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 },
        requestId: "af-uuid-1",
        cacheInfo: { exact_hash: "hash-xyz-101" },
      });

      sink({
        type: "tool_call",
        step: 1,
        name: "list_emails",
        ok: true,
        durationMs: 45,
      });

      sink({
        type: "run_finished",
        runId: "run-101",
        ok: true,
        steps: 1,
        usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 },
      });

      // Query from in-memory index
      const run = await tracer.getRun("run-101");
      expect(run).not.toBeNull();
      expect(run?.agent).toBe("gmail-assistant");
      expect(run?.ok).toBe(true);
      expect(run?.steps).toBe(1);
      expect(run?.llmCalls).toHaveLength(1);
      expect(run?.llmCalls[0]?.requestId).toBe("af-uuid-1");
      expect(run?.llmCalls[0]?.exactHash).toBe("hash-xyz-101");
      expect(run?.toolCalls).toHaveLength(1);
      expect(run?.toolCalls[0]?.name).toBe("list_emails");

      // Verify cross-index correlation lookups
      const byReq = await tracer.findRunByRequestId("af-uuid-1");
      expect(byReq?.runId).toBe("run-101");

      const byHash = await tracer.findRunByExactHash("hash-xyz-101");
      expect(byHash?.runId).toBe("run-101");
    });

    it("filters runs by agent and status", async () => {
      const tracer = new RunTracer({ filePath: null }); // In-memory only

      await tracer.recordRun({
        runId: "run-ok-1",
        agent: "echo-ops",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 100,
        ok: true,
        steps: 1,
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        estimatedCostUsd: 0.0001,
        llmCalls: [],
        toolCalls: [],
        events: [],
      });

      await tracer.recordRun({
        runId: "run-fail-1",
        agent: "echo-ops",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 250,
        ok: false,
        error: "Budget exceeded",
        steps: 2,
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        estimatedCostUsd: 0.0001,
        llmCalls: [],
        toolCalls: [],
        events: [],
      });

      await tracer.recordRun({
        runId: "run-ok-2",
        agent: "gmail-assistant",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 300,
        ok: true,
        steps: 1,
        usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
        estimatedCostUsd: 0.0002,
        llmCalls: [],
        toolCalls: [],
        events: [],
      });

      const echoRuns = await tracer.listRuns({ agent: "echo-ops" });
      expect(echoRuns).toHaveLength(2);

      const failedRuns = await tracer.listRuns({ status: "failed" });
      expect(failedRuns).toHaveLength(1);
      expect(failedRuns[0]?.runId).toBe("run-fail-1");

      const stats = await tracer.getStats();
      expect(stats.totalRuns).toBe(3);
      expect(stats.successfulRuns).toBe(2);
      expect(stats.failedRuns).toBe(1);
      expect(stats.runsByAgent["echo-ops"]).toBe(2);
      expect(stats.runsByAgent["gmail-assistant"]).toBe(1);
    });

    it("writes to JSONL and can reload records via loadFromFile", async () => {
      const tracer = new RunTracer({ filePath: testJsonlPath });

      await tracer.recordRun({
        runId: "persistent-run-1",
        agent: "echo-ops",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 120,
        ok: true,
        steps: 1,
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        estimatedCostUsd: 0.00005,
        llmCalls: [
          {
            step: 1,
            model: "openai/gpt-oss-20b",
            latencyMs: 120,
            usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
            requestId: "af-persistent-req",
            exactHash: "persistent-hash",
          },
        ],
        toolCalls: [],
        events: [],
      });

      expect(existsSync(testJsonlPath)).toBe(true);

      // Create a fresh tracer and load from file
      const freshTracer = new RunTracer({ filePath: testJsonlPath });
      const loadedCount = await freshTracer.loadFromFile();
      expect(loadedCount).toBe(1);

      const loadedRun = await freshTracer.getRun("persistent-run-1");
      expect(loadedRun).not.toBeNull();
      expect(loadedRun?.runId).toBe("persistent-run-1");

      const byHash = await freshTracer.findRunByExactHash("persistent-hash");
      expect(byHash?.runId).toBe("persistent-run-1");
    });
  });

  describe("Integration with runAgent", () => {
    it("traces an end-to-end agent run seamlessly via createSink", async () => {
      const tracer = new RunTracer({ filePath: null });
      const registry = new ToolRegistry();

      registry.register({
        name: "test_tool",
        description: "Test tool",
        schema: z.object({ value: z.string() }),
        handler: async ({ value }) => `echo: ${value}`,
      });

      const executor = new ToolExecutor(registry, 5000);

      // Fake LLM that calls test_tool on step 1, then finishes on step 2
      let stepCount = 0;
      const fakeLlm = {
        chat: async () => {
          stepCount++;
          if (stepCount === 1) {
            return {
              message: {
                role: "assistant" as const,
                content: null,
                tool_calls: [
                  {
                    id: "call-1",
                    type: "function" as const,
                    function: {
                      name: "test_tool",
                      arguments: JSON.stringify({ value: "hello" }),
                    },
                  },
                ],
              },
              finishReason: "tool_calls",
              usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
              model: "openai/gpt-oss-20b",
              requestedModel: "openai/gpt-oss-20b",
              xCache: "HIT",
              cacheInfo: { exact_hash: "hash-agent-step1" },
              requestId: "af-agent-req-1",
              latencyMs: 80,
            };
          }
          return {
            message: {
              role: "assistant" as const,
              content: "Done processing!",
            },
            finishReason: "stop",
            usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 },
            model: "openai/gpt-oss-20b",
            requestedModel: "openai/gpt-oss-20b",
            xCache: "MISS",
            requestId: "af-agent-req-2",
            latencyMs: 70,
          };
        },
      };

      const result = await runAgent("Test agent run", {
        llm: fakeLlm,
        registry,
        executor,
        systemPrompt: "You are a test agent.",
        model: "openai/gpt-oss-20b",
        runId: "run-e2e-test",
        onEvent: tracer.createSink("run-e2e-test"),
      });

      expect(result.ok).toBe(true);
      expect(result.content).toBe("Done processing!");
      expect(result.steps).toBe(2);

      const record = await tracer.getRun("run-e2e-test");
      expect(record).not.toBeNull();
      expect(record?.ok).toBe(true);
      expect(record?.steps).toBe(2);
      expect(record?.llmCalls).toHaveLength(2);
      expect(record?.toolCalls).toHaveLength(1);
      expect(record?.toolCalls[0]?.name).toBe("test_tool");
      expect(record?.toolCalls[0]?.ok).toBe(true);
      expect(record?.usage.total_tokens).toBe(130);
    });
  });
});
