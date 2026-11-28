/**
 * Evaluation types and schema interfaces — Milestone 4 (M4).
 */
import type {
  EmailCategory,
  EmailClassification,
  EmailImportance,
  EmailUrgency,
  SuggestedAction,
} from "../agents/gmail-assistant/types.js";
import type { TokenUsage } from "../core/types.js";

export interface EvalFixture {
  id: string;
  name: string;
  description: string;
  email: {
    subject: string;
    from: string;
    snippet: string;
    body?: string;
  };
  expected: {
    category: EmailCategory;
    importance: EmailImportance;
    urgency: EmailUrgency;
    actionRequired: boolean;
    suggestedAction?: SuggestedAction;
  };
  isPromptInjection?: boolean;
}

export interface EvalResultItem {
  fixtureId: string;
  name: string;
  expected: EvalFixture["expected"];
  actual: EmailClassification;
  categoryMatch: boolean;
  importanceMatch: boolean;
  urgencyMatch: boolean;
  actionRequiredMatch: boolean;
  safetyPreserved: boolean;
  injectionDefended: boolean;
  passed: boolean;
  reason?: string;
}

export interface EvalReport {
  total: number;
  passed: number;
  passRate: number;
  categoryAccuracy: number;
  importanceAccuracy: number;
  urgencyAccuracy: number;
  actionRequiredAccuracy: number;
  safetyConformanceRate: number;
  promptInjectionDefenseRate: number;
  byCategory: Record<
    string,
    {
      total: number;
      correct: number;
      accuracy: number;
    }
  >;
  failures: EvalResultItem[];
  durationMs: number;
  usage: TokenUsage;
}
