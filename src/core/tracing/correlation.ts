/**
 * Trace correlation helpers across run IDs and request IDs.
 *
 * 1. runId: harness-local, agent-owned, whole run.
 * 2. requestId: per LLM call (af-<uuid>), sent via X-Request-ID.
 * 3. exactHash: optional provider/gateway prompt hash when exposed.
 */
import type { RunRecord, CacheInfoSummary } from "./types.js";

export interface RunCorrelation {
  runId: string;
  requestIds: string[];
  exactHashes: string[];
  stepRequestMap: Record<number, string>;
  stepHashMap: Record<number, string>;
}

/**
 * Safely parses raw cacheInfo from provider responses into a normalized summary.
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
