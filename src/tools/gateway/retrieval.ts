/**
 * Gateway retrieval diagnostics (M2): recall_diagnostics, rerank_check.
 *
 * Both endpoints are POST + read-only: they run a lookup/score against the
 * configured gateway's cache and verifier, and mutate nothing. Network access
 * goes through `GatewayClient` so auth, timeouts, and error mapping stay
 * centralized.
 *
 * Initially built against Echo Gate's retrieval/verifier endpoints as the first
 * target.
 */
import { z } from "zod";
import type { ToolContext, ToolDef } from "../../core/types.js";
import type { GatewayClient } from "../../core/gateway/gateway-client.js";

/** Accept either a bare array or the common envelope shapes the gateway uses. */
function extractRows(data: unknown, keys: string[]): unknown[] {
  if (Array.isArray(data)) return data;
  for (const key of keys) {
    const value = (data as Record<string, unknown> | null)?.[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

// ---------- recall_diagnostics ----------
const MessageSchema = z.object({
  role: z.enum(["system", "user", "assistant"]).describe("Message role."),
  content: z.string().describe("Message content, verbatim."),
});

const RecallDiagnosticsArgs = z.object({
  model: z.string().min(1).describe("Model the prompt is intended for (e.g. openai/gpt-oss-20b)."),
  messages: z
    .array(MessageSchema)
    .min(1)
    .describe(
      "Full messages array to look up, in order. The last message is the query under test.",
    ),
});

export type RecallDiagnosticsArgs = z.infer<typeof RecallDiagnosticsArgs>;

export interface RecallDiagnosticsResult {
  /** Cache hits the gateway reports for this prompt (empty when nothing recalled). */
  results: unknown[];
  count: number;
  /** Gateway payload when it does not expose a list-shaped result. */
  response?: unknown;
}

export function createRecallDiagnosticsTool(client: GatewayClient): ToolDef<RecallDiagnosticsArgs> {
  return {
    name: "recall_diagnostics",
    description:
      "Ask the configured gateway whether a prompt would hit the cache: posts the full messages array for the given " +
      "model to exact-search and returns the recalled entries (exact/semantic match details). Use it to " +
      "explain why a prompt did or did not cache. Read-only.",
    schema: RecallDiagnosticsArgs,
    handler: async (
      args: RecallDiagnosticsArgs,
      ctx: ToolContext,
    ): Promise<RecallDiagnosticsResult> => {
      const data = await client.post<unknown>(
        "/api/v1/chat/completions/exact-search",
        { model: args.model, messages: args.messages },
        ctx.signal,
      );
      const results = extractRows(data, ["results", "matches", "data", "items"]);
      return results.length > 0
        ? { results, count: results.length }
        : { results, count: 0, response: data };
    },
  };
}

// ---------- rerank_check ----------
const RerankCheckArgs = z.object({
  query: z.string().min(1).describe("Query to rank the candidates against."),
  candidates: z
    .array(z.string().min(1))
    .min(1)
    .max(100)
    .describe("Candidate documents to score, in the order you want them referenced."),
});

export type RerankCheckArgs = z.infer<typeof RerankCheckArgs>;

export interface RerankCheckResult {
  /** Scored/ordered candidates as returned by the verifier. */
  ranking: unknown[];
  count: number;
  /** Gateway payload when it does not expose a list-shaped ranking. */
  response?: unknown;
}

export function createRerankCheckTool(client: GatewayClient): ToolDef<RerankCheckArgs> {
  return {
    name: "rerank_check",
    description:
      "Score candidate documents against a query with the configured gateway's rerank verifier: returns the ranking " +
      "(indices and scores) the gateway would use for retrieval. Use it to sanity-check retrieval " +
      "quality; it does not change any stored data. Read-only.",
    schema: RerankCheckArgs,
    handler: async (args: RerankCheckArgs, ctx: ToolContext): Promise<RerankCheckResult> => {
      const data = await client.post<unknown>(
        "/api/v1/verifier/predict/rerank",
        { query: args.query, candidates: args.candidates },
        ctx.signal,
      );
      const ranking = extractRows(data, ["ranking", "results", "predictions", "data"]);
      return ranking.length > 0
        ? { ranking, count: ranking.length }
        : { ranking, count: 0, response: data };
    },
  };
}
