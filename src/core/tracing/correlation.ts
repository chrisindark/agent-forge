/**
 * Trace correlation helpers across run IDs, request IDs, and gateway hashes — Milestone 3 (M3).
 *
 * Implements the 3-scope correlation model documented in ADR 0002:
 * 1. runId: harness-local, agent-owned, whole run.
 * 2. requestId: per LLM call (af-<uuid>), seeded via X-Request-ID.
 * 3. exactHash: gateway-inbound prompt hash, linking to /gateway-requests/by-hash/{hash}.
 *
 * Initially built against Echo Gate as the first target; `parseCacheInfo` is
 * intentionally generic because the core must stay gateway-agnostic.
 */
import type { GatewayClient } from "../gateway/gateway-client.js";
import type { RunRecord, CacheInfoSummary } from "./types.js";

export interface RunCorrelation {
  runId: string;
  requestIds: string[];
  exactHashes: string[];
  stepRequestMap: Record<number, string>;
  stepHashMap: Record<number, string>;
}

/**
 * Safely parses raw cacheInfo from gateway responses into a normalized CacheInfoSummary.
 */
export function parseCacheInfo(raw: unknown): CacheInfoSummary | undefined {
  if (!raw || typeof raw !== "object") return undefined;

  const obj = raw as Record<string, unknown>;
  const exactHash =
    typeof obj.exact_hash === "string"
      ? obj.exact_hash
      : typeof obj.exactHash === "string"
        ? obj.exactHash
        : undefined;

  const source = typeof obj.source === "string" ? obj.source : undefined;
  const cacheHit =
    typeof obj.cache_hit === "boolean"
      ? obj.cache_hit
      : typeof obj.cacheHit === "boolean"
        ? obj.cacheHit
        : undefined;

  const score = typeof obj.score === "number" ? obj.score : undefined;
  const intent = typeof obj.intent === "string" ? obj.intent : undefined;

  let latencyBreakdown: Record<string, number> | undefined;
  if (obj.latency_breakdown && typeof obj.latency_breakdown === "object") {
    latencyBreakdown = obj.latency_breakdown as Record<string, number>;
  } else if (obj.latencyBreakdown && typeof obj.latencyBreakdown === "object") {
    latencyBreakdown = obj.latencyBreakdown as Record<string, number>;
  }

  return {
    source,
    cacheHit,
    score,
    exactHash,
    intent,
    latencyBreakdown,
    raw,
  };
}

/**
 * Extracts correlation mappings from a completed RunRecord.
 */
export function extractRunCorrelation(record: RunRecord): RunCorrelation {
  const requestIds: string[] = [];
  const exactHashes: string[] = [];
  const stepRequestMap: Record<number, string> = {};
  const stepHashMap: Record<number, string> = {};

  for (const llmCall of record.llmCalls) {
    if (llmCall.requestId) {
      requestIds.push(llmCall.requestId);
      stepRequestMap[llmCall.step] = llmCall.requestId;
    }
    const hash = llmCall.exactHash ?? llmCall.cacheInfo?.exactHash;
    if (hash) {
      exactHashes.push(hash);
      stepHashMap[llmCall.step] = hash;
    }
  }

  return {
    runId: record.runId,
    requestIds: Array.from(new Set(requestIds)),
    exactHashes: Array.from(new Set(exactHashes)),
    stepRequestMap,
    stepHashMap,
  };
}

/**
 * Queries the configured gateway for a trace row matching an exact_hash.
 */
export async function lookupGatewayTraceByHash(
  gatewayClient: GatewayClient,
  exactHash: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const cleanHash = exactHash.trim();
  if (!cleanHash) throw new Error("exactHash cannot be empty");
  return gatewayClient.get(
    `/api/v1/gateway-requests/by-hash/${encodeURIComponent(cleanHash)}`,
    signal,
  );
}
