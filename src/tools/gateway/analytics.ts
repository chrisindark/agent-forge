/**
 * Echo Gate analytics tools (M2): cache_dashboard, latency_report.
 *
 * Read-only wrappers over `/api/v1/analytics/...`.
 */
import { z } from "zod";
import type { ToolDef } from "../../core/types.js";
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

// ---------- cache_dashboard ----------
const CacheDashboardArgs = z.object({
  time_range: TimeRangeArg,
});

export type CacheDashboardArgs = z.infer<typeof CacheDashboardArgs>;

export function createCacheDashboardTool(client: GatewayClient): ToolDef<CacheDashboardArgs> {
  return {
    name: "cache_dashboard",
    description:
      "Fetch Echo Gate's cache performance dashboard (KPIs + cache performance: hit rate, " +
      "rough savings) for the given time range. Read-only.",
    schema: CacheDashboardArgs,
    handler: async (args: CacheDashboardArgs, ctx: any) => {
      const query = buildQuery({ time_range: args.time_range });
      const dashboard = await client.get<unknown>(`/api/v1/analytics/dashboard${query}`, ctx.signal);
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
      "Fetch Echo Gate's latency distribution report per time range (where time went across requests). " +
      "Read-only.",
    schema: LatencyReportArgs,
    handler: async (args: LatencyReportArgs, ctx: any) => {
      const query = buildQuery({ time_range: args.time_range });
      const report = await client.get<unknown>(`/api/v1/analytics/latency${query}`, ctx.signal);
      return { report };
    },
  };
}