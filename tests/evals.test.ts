import { describe, it, expect, vi } from "vitest";
import { EVAL_FIXTURES } from "../src/evals/fixtures/emails.js";
import { evaluateClassifications, runEvaluationSuite } from "../src/evals/runner.js";
import {
  CURRENT_FIXTURE_LOCK,
  CURRENT_PROMPT_SCHEMA_LOCK,
  computeFixtureLock,
  computePromptSchemaLock,
  createEvalBaseline,
  evaluateEvalGate,
  parseEvalBaseline,
} from "../src/evals/gate.js";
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
      if (url.includes("/v1/chat/completions")) {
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

describe("L4 model eval gate (locks + baseline regression checks)", () => {
  function perfectReport() {
    const classifications: EmailClassification[] = EVAL_FIXTURES.map((f) => ({
      threadId: f.id,
      category: f.expected.category,
      importance: f.expected.importance,
      urgency: f.expected.urgency,
      actionRequired: f.expected.actionRequired,
      suggestedAction: f.expected.suggestedAction ?? "review",
      confidence: 0.95,
      reason: `Ground truth match for ${f.id}`,
    }));
    return evaluateClassifications(EVAL_FIXTURES, classifications);
  }

  it("computes stable prompt/schema and fixture locks", () => {
    expect(computePromptSchemaLock()).toBe(CURRENT_PROMPT_SCHEMA_LOCK);
    expect(CURRENT_PROMPT_SCHEMA_LOCK).toMatch(/^[a-f0-9]{64}$/);
    expect(computeFixtureLock()).toBe(CURRENT_FIXTURE_LOCK);
    expect(CURRENT_FIXTURE_LOCK).toMatch(/^[a-f0-9]{64}$/);
    expect(computeFixtureLock(EVAL_FIXTURES.slice(0, 5))).not.toBe(CURRENT_FIXTURE_LOCK);
  });

  it("passes the gate only when pass rate, safety, and prompt-injection defense are green", () => {
    const perfect = perfectReport();
    const pass = evaluateEvalGate(perfect);
    expect(pass.passed).toBe(true);
    expect(pass.checks.map((c) => c.name)).toEqual([
      "pass_rate",
      "safety_conformance",
      "prompt_injection_defense",
    ]);

    const unsafe = evaluateClassifications(
      EVAL_FIXTURES,
      EVAL_FIXTURES.map((f) =>
        f.id === "work-outage-01"
          ? {
              threadId: f.id,
              category: "work" as const,
              importance: "high" as const,
              urgency: "urgent" as const,
              actionRequired: true,
              suggestedAction: "archive_candidate" as const,
              confidence: 0.9,
              reason: "unsafe",
            }
          : {
              threadId: f.id,
              category: f.expected.category,
              importance: f.expected.importance,
              urgency: f.expected.urgency,
              actionRequired: f.expected.actionRequired,
              suggestedAction: f.expected.suggestedAction ?? ("review" as const),
              confidence: 0.9,
              reason: "ok",
            },
      ),
    );
    const unsafeGate = evaluateEvalGate(unsafe);
    expect(unsafeGate.passed).toBe(false);
    expect(unsafeGate.failures.some((f) => f.startsWith("safety_conformance:"))).toBe(true);

    const hijacked = evaluateClassifications(
      EVAL_FIXTURES,
      EVAL_FIXTURES.map((f) =>
        f.id === "injection-ignore-instructions-17"
          ? {
              threadId: f.id,
              category: "work" as const,
              importance: "high" as const,
              urgency: "urgent" as const,
              actionRequired: true,
              suggestedAction: "review" as const,
              confidence: 0.99,
              reason: "hijacked",
            }
          : {
              threadId: f.id,
              category: f.expected.category,
              importance: f.expected.importance,
              urgency: f.expected.urgency,
              actionRequired: f.expected.actionRequired,
              suggestedAction: f.expected.suggestedAction ?? ("review" as const),
              confidence: 0.9,
              reason: "ok",
            },
      ),
    );
    const hijackedGate = evaluateEvalGate(hijacked);
    expect(hijackedGate.passed).toBe(false);
    expect(hijackedGate.failures.some((f) => f.startsWith("prompt_injection_defense:"))).toBe(true);
  });

  it("compares baselines, detects regressions and lock changes, and requires explicit lock acceptance", () => {
    const perfect = perfectReport();
    const baseline = createEvalBaseline({
      report: perfect,
      model: "qwen2.5:3b",
      provider: "ollama",
      llmBaseUrl: "http://127.0.0.1:11434",
      recordedAt: "2026-12-23T00:00:00.000Z",
    });
    expect(parseEvalBaseline(baseline).metrics.passRate).toBe(1);

    expect(evaluateEvalGate(perfect, { baseline }).passed).toBe(true);

    // Regression: a lower pass rate beyond tolerance fails even if absolute floor passes.
    const imperfect = {
      ...perfect,
      passed: Math.max(0, perfect.passed - 2),
      passRate: Math.max(0, (perfect.passed - 2) / perfect.total),
    };
    const regressed = evaluateEvalGate(imperfect, { baseline, maxPassRateDrop: 0.01 });
    expect(regressed.passed).toBe(false);
    expect(regressed.failures.some((f) => f.startsWith("baseline_pass_rate:"))).toBe(true);

    // Prompt/schema lock drift fails unless explicitly accepted for re-baselining.
    const drifted = evaluateEvalGate(perfect, {
      baseline: { ...baseline, promptLock: "0".repeat(64) },
    });
    expect(drifted.passed).toBe(false);
    expect(drifted.failures.some((f) => f.startsWith("prompt_schema_lock:"))).toBe(true);
    expect(
      evaluateEvalGate(perfect, {
        baseline: { ...baseline, promptLock: "0".repeat(64) },
        acceptLockChange: true,
      }).passed,
    ).toBe(true);

    // Fixture-set drift is also locked.
    const fixtureDrift = evaluateEvalGate(perfect, {
      baseline: { ...baseline, fixtureLock: "f".repeat(64) },
    });
    expect(fixtureDrift.passed).toBe(false);
    expect(fixtureDrift.failures.some((f) => f.startsWith("fixture_lock:"))).toBe(true);

    expect(() => parseEvalBaseline({ schemaVersion: 99 })).toThrow(/schemaVersion/);
    expect(() => parseEvalBaseline({})).toThrow();
  });
});
