import { describe, it, expect } from "vitest";
import {
  TRAJECTORY_FIXTURES,
  runTrajectoryFixture,
  runTrajectorySuite,
} from "../src/evals/index.js";
import type { TrajectoryFixture } from "../src/evals/index.js";

describe("Trajectory Assertions & Replay Runner", () => {
  describe("Pre-recorded Trajectory Fixtures", () => {
    it("runs gmail-search-and-inspect", async () => {
      const fixture = TRAJECTORY_FIXTURES.find((f) => f.id === "gmail-search-and-inspect");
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

    it("runs gmail-self-correction-recovery", async () => {
      const fixture = TRAJECTORY_FIXTURES.find((f) => f.id === "gmail-self-correction-recovery");
      expect(fixture).toBeDefined();

      const result = await runTrajectoryFixture(fixture!);
      expect(result.passed).toBe(true);
      expect(result.failures).toEqual([]);
      expect(result.toolsMatched).toBe(true);
      expect(result.actualTools).toEqual(["get_email", "get_email"]);
      expect(result.actualSteps).toBe(3);
      expect(result.terminationReasonMatched).toBe(true);
      expect(result.actualTerminationReason).toBe("completed");
      expect(result.contentMatched).toBe(true);
    });
  });

  describe("runTrajectorySuite", () => {
    it("runs entire suite with 100% pass rate", async () => {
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
        agent: "gmail-assistant",
        userPrompt: "List emails",
        turns: [
          {
            response: {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_list",
                    type: "function",
                    function: { name: "list_emails", arguments: "{}" },
                  },
                ],
              },
            },
          },
          { response: { message: { role: "assistant", content: "done" } } },
        ],
        expected: {
          toolsInOrder: ["get_email"], // Intentionally mismatched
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
        agent: "gmail-assistant",
        userPrompt: "Get email",
        turns: [
          {
            response: {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_get",
                    type: "function",
                    function: { name: "get_email", arguments: JSON.stringify({ id: "wrong" }) },
                  },
                ],
              },
            },
          },
          { response: { message: { role: "assistant", content: "ok" } } },
        ],
        expected: {
          toolsInOrder: ["get_email"],
          argumentAssertions: [
            {
              toolName: "get_email",
              assert: (args) => {
                if (args.id !== "msg-inv-99") return "Expected id msg-inv-99";
              },
            },
          ],
        },
      };

      const result = await runTrajectoryFixture(fixture);
      expect(result.passed).toBe(false);
      expect(result.argumentErrors).toContain("Expected id msg-inv-99");
    });

    it("detects step count bounds violations", async () => {
      const fixture: TrajectoryFixture = {
        id: "test-step-bounds",
        name: "Test step bounds",
        description: "Asserts maxSteps bound breach",
        agent: "gmail-assistant",
        userPrompt: "List",
        turns: [
          {
            response: {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "c1",
                    type: "function",
                    function: { name: "list_emails", arguments: "{}" },
                  },
                ],
              },
            },
          },
          { response: { message: { role: "assistant", content: "Done" } } },
        ],
        expected: { toolsInOrder: ["list_emails"], maxSteps: 0 },
      };

      const result = await runTrajectoryFixture(fixture);
      expect(result.passed).toBe(false);
      expect(result.stepsWithinBounds).toBe(false);
    });

    it("detects termination reason mismatch", async () => {
      const fixture: TrajectoryFixture = {
        id: "test-termination-mismatch",
        name: "Test termination reason mismatch",
        description: "Asserts non-matching terminationReason is captured",
        agent: "gmail-assistant",
        userPrompt: "List",
        turns: [
          {
            response: {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "c1",
                    type: "function",
                    function: { name: "list_emails", arguments: "{}" },
                  },
                ],
              },
            },
          },
          { response: { message: { role: "assistant", content: "Done" } } },
        ],
        expected: {
          toolsInOrder: ["list_emails"],
          expectedTerminationReason: "max_steps_exceeded",
        },
      };

      const result = await runTrajectoryFixture(fixture);
      expect(result.passed).toBe(false);
      expect(result.terminationReasonMatched).toBe(false);
    });
  });
});
