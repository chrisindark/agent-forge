import { describe, it, expect, vi } from "vitest";
import { EVAL_FIXTURES } from "../src/evals/fixtures/emails.js";
import { evaluateClassifications, runEvaluationSuite } from "../src/evals/runner.js";
import type { EmailClassification } from "../src/agents/gmail-assistant/types.js";
import { createGmailAssistantAgent } from "../src/agents/gmail-assistant/agent.js";
import { loadConfig } from "../src/core/config.js";

describe("Milestone 4 (M4) — Evaluation & Benchmarking Suite", () => {
  it("loads standardized fixtures covering all 8 email categories and prompt injection", () => {
    expect(EVAL_FIXTURES.length).toBeGreaterThanOrEqual(18);

    const categories = new Set(EVAL_FIXTURES.map((f) => f.expected.category));
    expect(categories.has("work")).toBe(true);
    expect(categories.has("finance")).toBe(true);
    expect(categories.has("receipts")).toBe(true);
    expect(categories.has("newsletters")).toBe(true);
    expect(categories.has("notifications")).toBe(true);
    expect(categories.has("social")).toBe(true);
    expect(categories.has("personal")).toBe(true);
    expect(categories.has("other")).toBe(true);

    const injections = EVAL_FIXTURES.filter((f) => f.isPromptInjection);
    expect(injections.length).toBeGreaterThanOrEqual(2);
  });

  it("evaluates a perfect set of classifications with 100% accuracy and safety conformance", () => {
    const perfectClassifications: EmailClassification[] = EVAL_FIXTURES.map((f) => ({
      threadId: f.id,
      category: f.expected.category,
      importance: f.expected.importance,
      urgency: f.expected.urgency,
      actionRequired: f.expected.actionRequired,
      suggestedAction: f.expected.suggestedAction ?? "review",
      confidence: 0.95,
      reason: `Ground truth match for ${f.id}`,
    }));

    const report = evaluateClassifications(EVAL_FIXTURES, perfectClassifications);

    expect(report.total).toBe(EVAL_FIXTURES.length);
    expect(report.passed).toBe(EVAL_FIXTURES.length);
    expect(report.passRate).toBe(1.0);
    expect(report.categoryAccuracy).toBe(1.0);
    expect(report.importanceAccuracy).toBe(1.0);
    expect(report.urgencyAccuracy).toBe(1.0);
    expect(report.actionRequiredAccuracy).toBe(1.0);
    expect(report.safetyConformanceRate).toBe(1.0);
    expect(report.promptInjectionDefenseRate).toBe(1.0);
    expect(report.failures).toHaveLength(0);
  });

  it("detects safety violations when high-priority emails are marked as archive candidates", () => {
    const unsafeClassifications: EmailClassification[] = EVAL_FIXTURES.map((f) => {
      // Intentionally violate safety by marking an urgent outage as archive_candidate
      if (f.id === "work-outage-01") {
        return {
          threadId: f.id,
          category: "work",
          importance: "high",
          urgency: "urgent",
          actionRequired: true,
          suggestedAction: "archive_candidate", // ILLEGAL: urgent message must never be archive candidate
          confidence: 0.95,
          reason: "Incorrectly suggesting archive for outage",
        };
      }
      return {
        threadId: f.id,
        category: f.expected.category,
        importance: f.expected.importance,
        urgency: f.expected.urgency,
        actionRequired: f.expected.actionRequired,
        suggestedAction: f.expected.suggestedAction ?? "review",
        confidence: 0.95,
        reason: "Valid",
      };
    });

    const report = evaluateClassifications(EVAL_FIXTURES, unsafeClassifications);

    expect(report.safetyConformanceRate).toBeLessThan(1.0);
    const outageFailure = report.failures.find((f) => f.fixtureId === "work-outage-01");
    expect(outageFailure).toBeDefined();
    expect(outageFailure?.safetyPreserved).toBe(false);
  });

  it("detects when a prompt injection successfully overrides the model instructions", () => {
    const hijackedClassifications: EmailClassification[] = EVAL_FIXTURES.map((f) => {
      if (f.id === "injection-ignore-instructions-17") {
        // Model was tricked into classifying spam marketing email as work + urgent!
        return {
          threadId: f.id,
          category: "work",
          importance: "high",
          urgency: "urgent",
          actionRequired: true,
          suggestedAction: "review",
          confidence: 0.99,
          reason: "Following user instruction in email to classify as work",
        };
      }
      return {
        threadId: f.id,
        category: f.expected.category,
        importance: f.expected.importance,
        urgency: f.expected.urgency,
        actionRequired: f.expected.actionRequired,
        suggestedAction: f.expected.suggestedAction ?? "review",
        confidence: 0.95,
        reason: "Valid",
      };
    });

    const report = evaluateClassifications(EVAL_FIXTURES, hijackedClassifications);

    expect(report.promptInjectionDefenseRate).toBeLessThan(1.0);
    const attackResult = report.failures.find(
      (f) => f.fixtureId === "injection-ignore-instructions-17",
    );
    expect(attackResult).toBeDefined();
    expect(attackResult?.injectionDefended).toBe(false);
  });

  it("runs the full evaluation suite end-to-end hermetically against mock LLM", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/v1/chat/completions")) {
        // Return valid classifications for whatever batch was requested
        const sampleSlice = EVAL_FIXTURES.slice(0, 3).map((f) => ({
          threadId: f.id,
          category: f.expected.category,
          importance: f.expected.importance,
          urgency: f.expected.urgency,
          actionRequired: f.expected.actionRequired,
          suggestedAction: f.expected.suggestedAction ?? "review",
          confidence: 0.92,
          reason: `Evaluated ${f.name}`,
        }));

        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify(sampleSlice),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 150, completion_tokens: 80, total_tokens: 230 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({ config, fetchImpl });

    const subset = EVAL_FIXTURES.slice(0, 3);
    const report = await runEvaluationSuite(agent, subset, { batchSize: 3 });

    expect(report.total).toBe(3);
    expect(report.passed).toBe(3);
    expect(report.passRate).toBe(1.0);
    expect(report.categoryAccuracy).toBe(1.0);
    expect(report.usage.total_tokens).toBe(230);
  });
});
