import { describe, expect, it, vi } from "vitest";
import { GatewayClient } from "../src/core/gateway/gateway-client.js";
import { ToolRegistry } from "../src/core/tools/registry.js";
import { ToolExecutor } from "../src/core/tools/executor.js";
import {
  createListTracesTool,
  createGetTraceTool,
  createGetTraceByHashTool,
} from "../src/tools/gateway/traces.js";
import {
  createCacheDashboardTool,
  createLatencyReportTool,
  createListUsageTool,
} from "../src/tools/gateway/analytics.js";
import {
  createRecallDiagnosticsTool,
  createRerankCheckTool,
} from "../src/tools/gateway/retrieval.js";
import { createGatewayDiagnosticTools } from "../src/tools/gateway/index.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockFetch(routes: Record<string, Response>): typeof fetch {
  return vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = String(input);
    const match = Object.entries(routes).find(([path]) => url.includes(path));
    if (!match) return new Response("not found", { status: 404 });
    return match[1].clone();
  }) as unknown as typeof fetch;
}

describe("M2 diagnostic tools", () => {
  it("list_traces builds filter query and returns traces", async () => {
    const fetchImpl = mockFetch({
      "/api/v1/gateway-requests/": jsonResponse(200, {
        traces: [{ log_id: "a" }, { log_id: "b" }],
      }),
    });
    const client = new GatewayClient({ baseUrl: "http://gw", apiKey: "k", fetchImpl });
    const registry = new ToolRegistry().register(createListTracesTool(client));
    const outcome = await new ToolExecutor(registry).run(
      {
        id: "c1",
        type: "function",
        function: {
          name: "list_traces",
          arguments: JSON.stringify({
            routing_decision: "cache_hit",
            min_latency_ms: 100,
            has_error: false,
            evaluation_status: "OK",
            time_range: "24h",
            limit: 10,
          }),
        },
      },
      { runId: "t" },
    );
    expect(outcome.ok).toBe(true);
    const result = outcome.result as { traces: unknown[]; count: number };
    expect(result.count).toBe(2);
    const url = (fetchImpl as any).mock.calls[0][0] as string;
    expect(url).toContain("/api/v1/gateway-requests/");
    expect(url).toContain("routing_decision=cache_hit");
    expect(url).toContain("min_latency_ms=100");
    expect(url).toContain("has_error=false");
    expect(url).toContain("evaluation_status=OK");
    expect(url).toContain("time_range=24h");
    expect(url).toContain("limit=10");
  });

  it("list_traces accepts a bare array response", async () => {
    const fetchImpl = mockFetch({
      "/api/v1/gateway-requests/": jsonResponse(200, [{ log_id: "x" }]),
    });
    const client = new GatewayClient({ baseUrl: "http://gw", apiKey: "k", fetchImpl });
    const registry = new ToolRegistry().register(createListTracesTool(client));
    const outcome = await new ToolExecutor(registry).run(
      { id: "c1", type: "function", function: { name: "list_traces", arguments: "{}" } },
      { runId: "t" },
    );
    expect(outcome.ok).toBe(true);
    expect((outcome.result as { count: number }).count).toBe(1);
  });

  it("get_trace fetches by log_id", async () => {
    const fetchImpl = mockFetch({
      "/api/v1/gateway-requests/abc": jsonResponse(200, { log_id: "abc", latency_ms: 42 }),
    });
    const client = new GatewayClient({ baseUrl: "http://gw", apiKey: "k", fetchImpl });
    const registry = new ToolRegistry().register(createGetTraceTool(client));
    const outcome = await new ToolExecutor(registry).run(
      {
        id: "c1",
        type: "function",
        function: { name: "get_trace", arguments: JSON.stringify({ log_id: "abc" }) },
      },
      { runId: "t" },
    );
    expect(outcome.ok).toBe(true);
    expect((outcome.result as { trace: { log_id: string } }).trace.log_id).toBe("abc");
    const url = (fetchImpl as any).mock.calls[0][0] as string;
    expect(url).toContain("/api/v1/gateway-requests/abc");
  });

  it("get_trace_by_hash fetches by-hash path", async () => {
    const fetchImpl = mockFetch({
      "/api/v1/gateway-requests/by-hash/hash-123": jsonResponse(200, { exact_hash: "hash-123" }),
    });
    const client = new GatewayClient({ baseUrl: "http://gw", apiKey: "k", fetchImpl });
    const registry = new ToolRegistry().register(createGetTraceByHashTool(client));
    const outcome = await new ToolExecutor(registry).run(
      {
        id: "c1",
        type: "function",
        function: {
          name: "get_trace_by_hash",
          arguments: JSON.stringify({ exact_hash: "hash-123" }),
        },
      },
      { runId: "t" },
    );
    expect(outcome.ok).toBe(true);
    const url = (fetchImpl as any).mock.calls[0][0] as string;
    expect(url).toContain("/api/v1/gateway-requests/by-hash/hash-123");
  });

  it("cache_dashboard passes time_range", async () => {
    const fetchImpl = mockFetch({
      "/api/v1/analytics/dashboard": jsonResponse(200, { kpis: { hit_rate: 0.5 } }),
    });
    const client = new GatewayClient({ baseUrl: "http://gw", apiKey: "k", fetchImpl });
    const registry = new ToolRegistry().register(createCacheDashboardTool(client));
    const outcome = await new ToolExecutor(registry).run(
      {
        id: "c1",
        type: "function",
        function: { name: "cache_dashboard", arguments: JSON.stringify({ time_range: "7d" }) },
      },
      { runId: "t" },
    );
    expect(outcome.ok).toBe(true);
    const url = (fetchImpl as any).mock.calls[0][0] as string;
    expect(url).toContain("/api/v1/analytics/dashboard");
    expect(url).toContain("time_range=7d");
  });

  it("latency_report passes time_range", async () => {
    const fetchImpl = mockFetch({
      "/api/v1/analytics/latency": jsonResponse(200, { buckets: [] }),
    });
    const client = new GatewayClient({ baseUrl: "http://gw", apiKey: "k", fetchImpl });
    const registry = new ToolRegistry().register(createLatencyReportTool(client));
    const outcome = await new ToolExecutor(registry).run(
      { id: "c1", type: "function", function: { name: "latency_report", arguments: "{}" } },
      { runId: "t" },
    );
    expect(outcome.ok).toBe(true);
    const url = (fetchImpl as any).mock.calls[0][0] as string;
    expect(url).toContain("/api/v1/analytics/latency");
  });

  it("list_usage passes the window and normalizes rows", async () => {
    const fetchImpl = mockFetch({
      "/api/v1/llm-usage/": jsonResponse(200, { items: [{ model: "m", cost_usd: 0.01 }] }),
    });
    const client = new GatewayClient({ baseUrl: "http://gw", apiKey: "k", fetchImpl });
    const registry = new ToolRegistry().register(createListUsageTool(client));
    const outcome = await new ToolExecutor(registry).run(
      {
        id: "c1",
        type: "function",
        function: {
          name: "list_usage",
          arguments: JSON.stringify({
            start_time: "2026-11-01T00:00:00Z",
            end_time: "2026-11-28T00:00:00Z",
            limit: 10,
          }),
        },
      },
      { runId: "t" },
    );
    expect(outcome.ok).toBe(true);
    const result = outcome.result as { usage: unknown[]; count: number };
    expect(result.count).toBe(1);
    const url = (fetchImpl as any).mock.calls[0][0] as string;
    expect(url).toContain("/api/v1/llm-usage/");
    expect(url).toContain("start_time=2026-11-01T00");
    expect(url).toContain("limit=10");
  });

  it("recall_diagnostics posts model and messages to exact-search", async () => {
    const fetchImpl = mockFetch({
      "/api/v1/chat/completions/exact-search": jsonResponse(200, {
        results: [{ exact_hash: "h1", similarity: 1 }],
      }),
    });
    const client = new GatewayClient({ baseUrl: "http://gw", apiKey: "k", fetchImpl });
    const registry = new ToolRegistry().register(createRecallDiagnosticsTool(client));
    const messages = [{ role: "user", content: "why is my invoice late?" }];
    const outcome = await new ToolExecutor(registry).run(
      {
        id: "c1",
        type: "function",
        function: {
          name: "recall_diagnostics",
          arguments: JSON.stringify({ model: "openai/gpt-oss-20b", messages }),
        },
      },
      { runId: "t" },
    );
    expect(outcome.ok).toBe(true);
    expect((outcome.result as { count: number }).count).toBe(1);
    const [url, init] = (fetchImpl as any).mock.calls[0];
    expect(String(url)).toContain("/api/v1/chat/completions/exact-search");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ model: "openai/gpt-oss-20b", messages });
  });

  it("rerank_check posts query and candidates", async () => {
    const fetchImpl = mockFetch({
      "/api/v1/verifier/predict/rerank": jsonResponse(200, { ranking: [{ index: 1, score: 0.9 }] }),
    });
    const client = new GatewayClient({ baseUrl: "http://gw", apiKey: "k", fetchImpl });
    const registry = new ToolRegistry().register(createRerankCheckTool(client));
    const outcome = await new ToolExecutor(registry).run(
      {
        id: "c1",
        type: "function",
        function: {
          name: "rerank_check",
          arguments: JSON.stringify({ query: "refund policy", candidates: ["a", "b"] }),
        },
      },
      { runId: "t" },
    );
    expect(outcome.ok).toBe(true);
    expect((outcome.result as { count: number }).count).toBe(1);
    const [url, init] = (fetchImpl as any).mock.calls[0];
    expect(String(url)).toContain("/api/v1/verifier/predict/rerank");
    expect(JSON.parse(init.body)).toEqual({ query: "refund policy", candidates: ["a", "b"] });
  });

  it("binds the full nine-tool catalog", () => {
    const client = new GatewayClient({
      baseUrl: "http://gw",
      apiKey: "k",
      fetchImpl: mockFetch({}),
    });
    expect(
      createGatewayDiagnosticTools(client)
        .map((tool) => tool.name)
        .sort(),
    ).toEqual([
      "cache_dashboard",
      "gateway_health",
      "get_trace",
      "get_trace_by_hash",
      "latency_report",
      "list_traces",
      "list_usage",
      "recall_diagnostics",
      "rerank_check",
    ]);
  });

  it("propagates gateway errors as tool_error (never throws)", async () => {
    const fetchImpl = (async () =>
      new Response("nope", { status: 404 })) as unknown as typeof fetch;
    const client = new GatewayClient({ baseUrl: "http://gw", apiKey: "k", fetchImpl });
    const registry = new ToolRegistry().register(createGetTraceTool(client));
    const outcome = await new ToolExecutor(registry).run(
      {
        id: "c1",
        type: "function",
        function: { name: "get_trace", arguments: JSON.stringify({ log_id: "missing" }) },
      },
      { runId: "t" },
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("tool_error");
  });
});
