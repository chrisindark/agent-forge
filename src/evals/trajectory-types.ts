/**
 * Trajectory assertion and replay types — Milestone 4 (M4).
 *
 * Implements deterministic trajectory testing without live LLM non-determinism:
 * - Replays pre-recorded agent turns.
 * - Asserts chronological tool invocation sequences and argument constraints.
 * - Enforces step count bounds and structured termination reasons.
 */
import type { ChatResponse } from "../core/llm-client.js";
import type { AgentResult, RunEvent, TerminationReason } from "../core/types.js";

export interface TrajectoryTurn {
  response: Partial<ChatResponse> & {
    message: {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    };
  };
}

export interface ArgumentAssertion {
  toolName: string;
  /**
   * Predicate that inspects tool arguments. Returns true/void if valid,
   * false or an error message string if invalid.
   */
  assert: (args: Record<string, unknown>) => boolean | string | void;
}

export interface ExpectedTrajectory {
  /** Expected tool names in chronological invocation order. */
  toolsInOrder: string[];
  /** Argument validation rules checked in sequence for tool calls. */
  argumentAssertions?: ArgumentAssertion[];
  /** Expected structured termination reason (defaults to "completed"). */
  expectedTerminationReason?: TerminationReason;
  /** Minimum number of agent steps required. */
  minSteps?: number;
  /** Maximum number of agent steps permitted. */
  maxSteps?: number;
  /** Strings or RegExps that must appear in the final content. */
  contentPatterns?: Array<string | RegExp>;
}

export interface TrajectoryFixture {
  id: string;
  name: string;
  description: string;
  agent: "echo-ops" | "gmail-assistant";
  userPrompt: string;
  turns: TrajectoryTurn[];
  expected: ExpectedTrajectory;
}

export interface TrajectoryAssertionResult {
  fixtureId: string;
  name: string;
  passed: boolean;
  actualTools: string[];
  expectedTools: string[];
  toolsMatched: boolean;
  actualSteps: number;
  stepsWithinBounds: boolean;
  terminationReasonMatched: boolean;
  actualTerminationReason?: TerminationReason;
  expectedTerminationReason?: TerminationReason;
  contentMatched: boolean;
  argumentErrors: string[];
  failures: string[];
  result: AgentResult;
  events: RunEvent[];
}

export interface TrajectorySuiteReport {
  total: number;
  passed: number;
  failed: number;
  passRate: number;
  results: TrajectoryAssertionResult[];
  durationMs: number;
}
