/**
 * Gateway trace tools (M2): list_traces, get_trace, get_trace_by_hash.
 *
 * Read-only wrappers over `/api/v1/gateway-requests/...`. All network access
 * goes through `GatewayClient` so auth, timeouts, and error mapping stay
 * centralized.
 *
 * Initially built against Echo Gate's trace endpoints as the first target.
 */
import { z } from "zod";
import type { ToolContext, ToolDef } from "../../core/types.js";
import type { GatewayClient } from "../../core/gateway/gateway-client.js";

const TimeRangeSchema = z.string().optional();

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    qs.set(key, String(value));
  }
  const str = qs.toString();
  return str ? `?${str}` : "";
}

// ---------- list_traces ----------
const ListTracesArgs = z.object({
  routing_decision: z
    .string()
    .optional()
    .describe("Filter by routing decision (e.g. cache_hit, cache_miss, llm)."),
  min_latency_ms: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Only traces with latency >= this value (ms)."),
  has_error: z.boolean().optional().describe("When true, only traces that recorded an error."),
  evaluation_status: z
    .string()
    .optional()
    .describe("Filter by cache evaluation status (e.g. FAILED)."),
  time_range: TimeRangeSchema.describe("Time window for the query (e.g. 24h, 7d)."),
  limit: z.number().int().positive().optional().default(50).describe("Max traces to return."),
});

export type ListTracesArgs = z.infer<typeof ListTracesArgs>;

export interface TraceSummary {
  log_id?: string;
  id?: string;
  [key: string]: unknown;
}

export function createListTracesTool(client: GatewayClient): ToolDef<ListTracesArgs> {
  return {
    name: "list_traces",
    description:
      "List recent gateway request traces from the configured gateway, optionally filtered by routing decision, " +
      "minimum latency, error presence, evaluation status, time range, and limit. Read-only.",
    schema: ListTracesArgs,
    handler: async (args: ListTracesArgs, ctx: ToolContext) => {
      const query = buildQuery({
        routing_decision: args.routing_decision,
        min_latency_ms: args.min_latency_ms,
        has_error: args.has_error,
        evaluation_status: args.evaluation_status,
        time_range: args.time_range,
        limit: args.limit,
      });
      const data = await client.get<unknown>(`/api/v1/gateway-requests/${query}`, ctx.signal);
      const traces = Array.isArray(data)
        ? data
        : Array.isArray((data as { traces?: unknown[] })?.traces)
          ? (data as { traces: unknown[] }).traces
          : Array.isArray((data as { items?: unknown[] })?.items)
            ? (data as { items: unknown[] }).items
            : [];
      return { traces, count: traces.length };
    },
  };
}

// ---------- get_trace ----------
const GetTraceArgs = z.object({
  log_id: z.string().min(1).describe("Gateway request log id to fetch."),
});

export type GetTraceArgs = z.infer<typeof GetTraceArgs>;

export function createGetTraceTool(client: GatewayClient): ToolDef<GetTraceArgs> {
  return {
    name: "get_trace",
    description:
      "Fetch a single gateway request trace by its log id, including latency breakdown, routing decision, " +
      "and where time was spent. Read-only.",
    schema: GetTraceArgs,
    handler: async (args: GetTraceArgs, ctx: ToolContext) => {
      const trace = await client.get<unknown>(
        `/api/v1/gateway-requests/${encodeURIComponent(args.log_id)}`,
        ctx.signal,
      );
      return { trace };
    },
  };
}

// ---------- get_trace_by_hash ----------
const GetTraceByHashArgs = z.object({
  exact_hash: z.string().min(1).describe("Exact prompt hash (cache_info.exact_hash) to look up."),
});

export type GetTraceByHashArgs = z.infer<typeof GetTraceByHashArgs>;

export function createGetTraceByHashTool(client: GatewayClient): ToolDef<GetTraceByHashArgs> {
  return {
    name: "get_trace_by_hash",
    description:
      "Fetch the gateway request trace matching an exact prompt hash (cache_info.exact_hash). " +
      "This is the durable run↔trace join path (ADR 0002). Read-only.",
    schema: GetTraceByHashArgs,
    handler: async (args: GetTraceByHashArgs, ctx: ToolContext) => {
      const trace = await client.get<unknown>(
        `/api/v1/gateway-requests/by-hash/${encodeURIComponent(args.exact_hash)}`,
        ctx.signal,
      );
      return { trace };
    },
  };
}
