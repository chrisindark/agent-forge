/**
 * Cost calculation utilities for LLM token usage — Milestone 3 (M3).
 */
import type { TokenUsage } from "../types.js";

export interface ModelPricingRate {
  promptPerMillion: number;
  completionPerMillion: number;
}

export const DEFAULT_MODEL_RATES: Record<string, ModelPricingRate> = {
  "openai/gpt-oss-20b": { promptPerMillion: 0.15, completionPerMillion: 0.6 },
  "groq/llama-3.3-70b-versatile": { promptPerMillion: 0.59, completionPerMillion: 0.79 },
  "llama-3.3-70b-versatile": { promptPerMillion: 0.59, completionPerMillion: 0.79 },
  "groq/llama-3.1-8b-instant": { promptPerMillion: 0.05, completionPerMillion: 0.08 },
  "llama-3.1-8b-instant": { promptPerMillion: 0.05, completionPerMillion: 0.08 },
  "groq/mixtral-8x7b-32768": { promptPerMillion: 0.24, completionPerMillion: 0.24 },
  "mixtral-8x7b-32768": { promptPerMillion: 0.24, completionPerMillion: 0.24 },
};

/** Default fallback rate when a model is not explicitly listed and not local. */
export const DEFAULT_FALLBACK_RATE: ModelPricingRate = {
  promptPerMillion: 0.15,
  completionPerMillion: 0.5,
};

/**
 * Calculates estimated USD cost for token usage of a given model.
 * Local models (Ollama, Qwen, DeepSeek local, localhost) default to $0.00.
 */
export function calculateModelCost(
  model: string,
  usage: TokenUsage,
  customRates?: Record<string, ModelPricingRate>,
): number {
  if (!usage || (usage.prompt_tokens === 0 && usage.completion_tokens === 0)) {
    return 0;
  }

  const normalized = model.toLowerCase().trim();

  // 1. Check if model is local / ollama / free
  if (
    normalized.startsWith("ollama") ||
    normalized.startsWith("qwen") ||
    normalized.includes("localhost") ||
    normalized.includes("local")
  ) {
    return 0;
  }

  // 2. Lookup in customRates or DEFAULT_MODEL_RATES
  const rates =
    customRates?.[model] ??
    customRates?.[normalized] ??
    DEFAULT_MODEL_RATES[model] ??
    DEFAULT_MODEL_RATES[normalized] ??
    DEFAULT_FALLBACK_RATE;

  const promptCost = (usage.prompt_tokens / 1_000_000) * rates.promptPerMillion;
  const completionCost = (usage.completion_tokens / 1_000_000) * rates.completionPerMillion;
  const total = promptCost + completionCost;

  // Round to 6 decimal places (micro-dollars)
  return Math.round(total * 1_000_000) / 1_000_000;
}
