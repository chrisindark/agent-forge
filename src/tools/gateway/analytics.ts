/**
 * Gateway analytics tools (M2): cache_dashboard, latency_report, list_usage.
 *
 * Read-only wrappers over `/api/v1/analytics/...` and `/api/v1/llm-usage/`.
 *
 * Initially built against Echo Gate's analytics endpoints as the first target.
 */
import { z } from "zod";
import type { ToolContext, ToolDef } from "../../core/types.js";
import type { GatewayClient } from "../../core/gateway/gateway-client.js";

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    qs.set(key, String(value));
  }
  const str = qs.toString();
  return str ? `?${str}` : "";
}

const TimeRangeArg = z.string().optional().describe("Time window for the report (e.g. 24h, 7d).");

/** Accept either a bare array or the common envelope shapes the gateway uses. */
function extractRows(data: unknown, keys: string[]): unknown[] {
  if (Array.isArray(data)) return data;
  for (const key of keys) {
    const value = (data as Record<string, unknown> | null)?.[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

// ---------- cache_dashboard ----------
const CacheDashboardArgs = z.object({
  time_range: TimeRangeArg,
});

export type CacheDashboardArgs = z.infer<typeof CacheDashboardArgs>;

export function createCacheDashboardTool(client: GatewayClient): ToolDef<CacheDashboardArgs> {
  return {
    name: "cache_dashboard",
    description:
      "Fetch the configured gateway's cache performance dashboard (KPIs + cache performance: hit rate, " +
      "rough savings) for the given time range. Read-only.",
    schema: CacheDashboardArgs,
    handler: async (args: CacheDashboardArgs, ctx: ToolContext) => {
      const query = buildQuery({ time_range: args.time_range });
      const dashboard = await client.get<unknown>(
        `/api/v1/analytics/dashboard${query}`,
        ctx.signal,
      );
      return { dashboard };
    },
  };
}

// ---------- latency_report ----------
const LatencyReportArgs = z.object({
  time_range: TimeRangeArg,
});

export type LatencyReportArgs = z.infer<typeof LatencyReportArgs>;

export function createLatencyReportTool(client: GatewayClient): ToolDef<LatencyReportArgs> {
  return {
    name: "latency_report",
    description:
      "Fetch the configured gateway's latency distribution report per time range (where time went across requests). " +
      "Read-only.",
    schema: LatencyReportArgs,
    handler: async (args: LatencyReportArgs, ctx: ToolContext) => {
      const query = buildQuery({ time_range: args.time_range });
      const report = await client.get<unknown>(`/api/v1/analytics/latency${query}`, ctx.signal);
      return { report };
    },
  };
}

// ---------- list_usage ----------
const ListUsageArgs = z.object({
  start_time: z
    .string()
    .optional()
    .describe("Start of the window (ISO-8601 timestamp, e.g. 2026-11-01T00:00:00Z)."),
  end_time: z
    .string()
    .optional()
    .describe("End of the window (ISO-8601 timestamp, e.g. 2026-11-28T00:00:00Z)."),
  limit: z
    .number()
    .int()
    .positive()
    .max(1000)
    .optional()
    .default(50)
    .describe("Max usage rows to return."),
});

export type ListUsageArgs = z.infer<typeof ListUsageArgs>;

export function createListUsageTool(client: GatewayClient): ToolDef<ListUsageArgs> {
  return {
    name: "list_usage",
    description:
      "List the configured gateway's LLM usage/spend rows (one per billed call: model, tokens, cost, timestamp) for a " +
      "start/end window. This is the historical usage record; for aggregates use cache_dashboard. Read-only.",
    schema: ListUsageArgs,
    handler: async (args: ListUsageArgs, ctx: ToolContext) => {
      const query = buildQuery({
        start_time: args.start_time,
        end_time: args.end_time,
        limit: args.limit,
      });
      const data = await client.get<unknown>(`/api/v1/llm-usage/${query}`, ctx.signal);
      const usage = extractRows(data, ["usage", "items", "rows", "data", "results"]);
      return { usage, count: usage.length };
    },
  };
}
