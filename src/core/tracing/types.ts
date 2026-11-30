/**
 * Tracing and run observability types — Milestone 3 (M3).
 */
import type { TokenUsage, RunEvent, TerminationReason } from "../types.js";

export interface CacheInfoSummary {
  source?: "exact" | "sem" | "llm" | string;
  cacheHit?: boolean;
  score?: number;
  exactHash?: string;
  intent?: string;
  latencyBreakdown?: Record<string, number>;
  raw?: unknown;
}

export interface LlmCallRecord {
  step: number;
  model: string;
  latencyMs: number;
  usage: TokenUsage;
  requestId: string;
  cacheInfo?: CacheInfoSummary;
  exactHash?: string;
  estimatedCostUsd?: number;
}

export interface ToolCallRecord {
  step: number;
  name: string;
  ok: boolean;
  durationMs: number;
  error?: string;
}

export interface RunRecord {
  runId: string;
  agent: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  ok: boolean;
  steps: number;
  usage: TokenUsage;
  estimatedCostUsd: number;
  terminationReason?: TerminationReason;
  error?: string;
  llmCalls: LlmCallRecord[];
  toolCalls: ToolCallRecord[];
  events: RunEvent[];
}

export interface RunTracerFilter {
  agent?: string;
  status?: "ok" | "failed";
  limit?: number;
  offset?: number;
  minDurationMs?: number;
}

export interface RunTracerStats {
  totalRuns: number;
  successfulRuns: number;
  failedRuns: number;
  totalTokens: number;
  totalCostUsd: number;
  averageLatencyMs: number;
  runsByAgent: Record<string, number>;
}
