import { describe, it, expect } from "vitest";
import {
  TRAJECTORY_FIXTURES,
  runTrajectoryFixture,
  runTrajectorySuite,
  assertTrajectory,
  ReplayLlm,
  createHermeticTestEnvironment,
} from "../src/evals/index.js";
import type { TrajectoryFixture } from "../src/evals/index.js";

describe("Milestone 4 — Trajectory Assertions & Replay Runner", () => {
  describe("Pre-recorded Trajectory Fixtures", () => {
    it("successfully runs and asserts echo-ops-health-and-slowest-trace", async () => {
      const fixture = TRAJECTORY_FIXTURES.find(
        (f) => f.id === "echo-ops-health-and-slowest-trace",
      );
      expect(fixture).toBeDefined();

      const result = await runTrajectoryFixture(fixture!);
      expect(result.passed).toBe(true);
      expect(result.failures).toEqual([]);
      expect(result.toolsMatched).toBe(true);
      expect(result.actualTools).toEqual([
        "gateway_health",
        "list_traces",
        "get_trace_by_hash",
      ]);
      expect(result.stepsWithinBounds).toBe(true);
      expect(result.actualSteps).toBe(4);
      expect(result.terminationReasonMatched).toBe(true);
      expect(result.actualTerminationReason).toBe("completed");
      expect(result.contentMatched).toBe(true);
      expect(result.argumentErrors).toEqual([]);
    });

    it("successfully runs and asserts echo-ops-cache-latency-analytics", async () => {
      const fixture = TRAJECTORY_FIXTURES.find(
        (f) => f.id === "echo-ops-cache-latency-analytics",
      );
      expect(fixture).toBeDefined();

      const result = await runTrajectoryFixture(fixture!);
      expect(result.passed).toBe(true);
      expect(result.failures).toEqual([]);
      expect(result.toolsMatched).toBe(true);
      expect(result.actualTools).toEqual(["cache_dashboard", "latency_report"]);
      expect(result.actualSteps).toBe(3);
      expect(result.terminationReasonMatched).toBe(true);
      expect(result.actualTerminationReason).toBe("completed");
      expect(result.contentMatched).toBe(true);
    });

    it("successfully runs and asserts gmail-search-and-inspect", async () => {
      const fixture = TRAJECTORY_FIXTURES.find(
        (f) => f.id === "gmail-search-and-inspect",
      );
      expect(fixture).toBeDefined();

      const result = await runTrajectoryFixture(fixture!);
      expect(result.passed).toBe(true);
      expect(result.failures).toEqual([]);
      expect(result.toolsMatched).toBe(true);
      expect(result.actualTools).toEqual(["list_emails", "get_email"]);
      expect(result.actualSteps).toBe(3);
      expect(result.terminationReasonMatched).toBe(true);
      expect(result.actualTerminationReason).toBe("completed");
      expect(result.contentMatched).toBe(true);
    });

    it("successfully runs and asserts echo-ops-self-correction-recovery", async () => {
      const fixture = TRAJECTORY_FIXTURES.find(
        (f) => f.id === "echo-ops-self-correction-recovery",
      );
      expect(fixture).toBeDefined();

      const result = await runTrajectoryFixture(fixture!);
      expect(result.passed).toBe(true);
      expect(result.failures).toEqual([]);
      expect(result.toolsMatched).toBe(true);
      expect(result.actualTools).toEqual(["get_trace", "gateway_health"]);
      expect(result.actualSteps).toBe(3);
      expect(result.terminationReasonMatched).toBe(true);
      expect(result.actualTerminationReason).toBe("completed");
      expect(result.contentMatched).toBe(true);
    });
  });

  describe("runTrajectorySuite", () => {
    it("runs entire standardized suite with 100% pass rate", async () => {
      const report = await runTrajectorySuite(TRAJECTORY_FIXTURES);

      expect(report.total).toBe(TRAJECTORY_FIXTURES.length);
      expect(report.passed).toBe(TRAJECTORY_FIXTURES.length);
      expect(report.failed).toBe(0);
      expect(report.passRate).toBe(1.0);
      expect(report.durationMs).toBeGreaterThan(0);
      expect(report.results.every((r) => r.passed)).toBe(true);
    });
  });

  describe("Trajectory Assertion Invariants (Negative & Edge Cases)", () => {
    it("detects tool sequence mismatch", async () => {
      const fixture: TrajectoryFixture = {
        id: "test-tool-mismatch",
        name: "Test tool sequence mismatch",
        description: "Asserts that unexpected tool sequence fails",
        agent: "echo-ops",
        userPrompt: "Health check",
        turns: [
          {
            response: {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_health",
                    type: "function",
                    function: { name: "gateway_health", arguments: "{}" },
                  },
                ],
              },
            },
          },
          {
            response: {
              message: {
                role: "assistant",
                content: "All operational",
              },
            },
          },
        ],
        expected: {
          toolsInOrder: ["list_traces"], // Intentionally mismatched
        },
      };

      const result = await runTrajectoryFixture(fixture);
      expect(result.passed).toBe(false);
      expect(result.toolsMatched).toBe(false);
      expect(result.failures.some((f) => f.includes("Tool sequence mismatch"))).toBe(true);
    });

    it("detects argument assertion failure", async () => {
      const fixture: TrajectoryFixture = {
        id: "test-arg-failure",
        name: "Test argument assertion failure",
        description: "Asserts that invalid tool argument triggers a failure",
        agent: "echo-ops",
        userPrompt: "Cache check",
        turns: [
          {
            response: {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_cache",
                    type: "function",
                    function: {
                      name: "cache_dashboard",
                      arguments: JSON.stringify({ time_range: "1h" }),
                    },
                  },
                ],
              },
            },
          },
          {
            response: {
              message: {
                role: "assistant",
                content: "Cache hit rate is 90%",
              },
            },
          },
        ],
        expected: {
          toolsInOrder: ["cache_dashboard"],
          argumentAssertions: [
            {
              toolName: "cache_dashboard",
              assert: (args) => {
                if (args.time_range !== "24h") {
                  return "Expected time_range to be 24h";
                }
              },
            },
          ],
        },
      };

      const result = await runTrajectoryFixture(fixture);
      expect(result.passed).toBe(false);
      expect(result.argumentErrors).toContain("Expected time_range to be 24h");
      expect(result.failures.some((f) => f.includes("Expected time_range to be 24h"))).toBe(true);
    });

    it("detects step count bounds violations", async () => {
      const fixture: TrajectoryFixture = {
        id: "test-step-bounds",
        name: "Test step bounds",
        description: "Asserts maxSteps bound breach",
        agent: "echo-ops",
        userPrompt: "Health check",
        turns: [
          {
            response: {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_h",
                    type: "function",
                    function: { name: "gateway_health", arguments: "{}" },
                  },
                ],
              },
            },
          },
          {
            response: {
              message: {
                role: "assistant",
                content: "Healthy",
              },
            },
          },
        ],
        expected: {
          toolsInOrder: ["gateway_health"],
          maxSteps: 0, // Intentionally impossible maxSteps bound
        },
      };

      const result = await runTrajectoryFixture(fixture);
      expect(result.passed).toBe(false);
      expect(result.stepsWithinBounds).toBe(false);
      expect(result.failures.some((f) => f.includes("exceeds maxSteps 0"))).toBe(true);
    });

    it("detects termination reason mismatch", async () => {
      const fixture: TrajectoryFixture = {
        id: "test-termination-mismatch",
        name: "Test termination reason mismatch",
        description: "Asserts non-matching terminationReason is captured",
        agent: "echo-ops",
        userPrompt: "Health check",
        turns: [
          {
            response: {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_h",
                    type: "function",
                    function: { name: "gateway_health", arguments: "{}" },
                  },
                ],
              },
            },
          },
          {
            response: {
              message: {
                role: "assistant",
                content: "Done",
              },
            },
          },
        ],
        expected: {
          toolsInOrder: ["gateway_health"],
          expectedTerminationReason: "max_steps_exceeded", // Intentionally mismatched
        },
      };

      const result = await runTrajectoryFixture(fixture);
      expect(result.passed).toBe(false);
      expect(result.terminationReasonMatched).toBe(false);
      expect(
        result.failures.some((f) =>
          f.includes(
            'Termination reason mismatch: expected "max_steps_exceeded" but got "completed"',
          ),
        ),
      ).toBe(true);
    });

    it("detects missing content pattern", async () => {
      const fixture: TrajectoryFixture = {
        id: "test-content-pattern",
        name: "Test content pattern mismatch",
        description: "Asserts missing required content substring fails assertion",
        agent: "echo-ops",
        userPrompt: "Health check",
        turns: [
          {
            response: {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_h",
                    type: "function",
                    function: { name: "gateway_health", arguments: "{}" },
                  },
                ],
              },
            },
          },
          {
            response: {
              message: {
                role: "assistant",
                content: "All good",
              },
            },
          },
        ],
        expected: {
          toolsInOrder: ["gateway_health"],
          contentPatterns: ["CRITICAL_FAILURE_DETECTED"],
        },
      };

      const result = await runTrajectoryFixture(fixture);
      expect(result.passed).toBe(false);
      expect(result.contentMatched).toBe(false);
      expect(
        result.failures.some((f) =>
          f.includes('Final content does not contain expected substring "CRITICAL_FAILURE_DETECTED"'),
        ),
      ).toBe(true);
    });
  });
});
