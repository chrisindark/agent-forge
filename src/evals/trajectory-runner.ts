/**
 * Trajectory assertion engine and replay runner — Milestone 4 (M4).
 *
 * Implements deterministic trajectory testing without live LLM non-determinism:
 * - Replays pre-recorded agent turns.
 * - Asserts chronological tool invocation sequences and argument constraints.
 * - Enforces step count bounds and structured termination reasons.
 */
import type { ChatRequest, ChatResponse, LlmLike } from "../core/llm-client.js";
import { runAgent } from "../core/agent-loop.js";
import { ToolRegistry } from "../core/tools/registry.js";
import { ToolExecutor } from "../core/tools/executor.js";
import type { AgentResult, RunEvent } from "../core/types.js";
import { GatewayClient } from "../core/gateway/gateway-client.js";
import { createGatewayDiagnosticTools } from "../tools/gateway/index.js";
import { GmailClient } from "../tools/gmail/gmail-client.js";
import { createGmailAssistantTools } from "../agents/gmail-assistant/tools.js";
import type {
  TrajectoryFixture,
  TrajectoryAssertionResult,
  TrajectorySuiteReport,
  TrajectoryTurn,
} from "./trajectory-types.js";

/**
 * Scripted fake LLM: pops the next canned turn from the fixture, records every request.
 */
export class ReplayLlm implements LlmLike {
  readonly requests: ChatRequest[] = [];
  readonly responses: ChatResponse[] = [];
  private cursor = 0;

  constructor(private readonly turns: TrajectoryTurn[]) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.requests.push(structuredClone(req));
    const turn = this.turns[this.cursor++];
    if (!turn) {
      throw new Error(`ReplayLlm exhausted at turn ${this.cursor}`);
    }
    const r = turn.response;
    const resp: ChatResponse = {
      message: r.message,
      finishReason: r.finishReason ?? (r.message.tool_calls?.length ? "tool_calls" : "stop"),
      usage: r.usage ?? { prompt_tokens: 50, completion_tokens: 25, total_tokens: 75 },
      model: r.model ?? "replay-model",
      requestedModel: r.requestedModel ?? "replay-model",
      xCache: r.xCache ?? null,
      requestId: r.requestId ?? `replay-req-${this.cursor}`,
      latencyMs: r.latencyMs ?? 5,
      cacheInfo: r.cacheInfo,
    };
    this.responses.push(resp);
    return resp;
  }
}

/**
 * Evaluates whether an agent run's recorded trajectory matches all expected invariants.
 */
export function assertTrajectory(
  fixture: TrajectoryFixture,
  result: AgentResult,
  events: RunEvent[],
  toolInvocations: Array<{ step: number; name: string; args: Record<string, unknown> }>,
): TrajectoryAssertionResult {
  const failures: string[] = [];
  const argumentErrors: string[] = [];

  // 1. Tool Sequence Assertion
  const actualTools: string[] = [];
  for (const e of events) {
    if (e.type === "tool_call") {
      actualTools.push(e.name);
    }
  }

  const expectedTools = fixture.expected.toolsInOrder;
  const toolsMatched =
    actualTools.length === expectedTools.length &&
    actualTools.every((t, idx) => t === expectedTools[idx]);

  if (!toolsMatched) {
    failures.push(
      `Tool sequence mismatch: expected [${expectedTools.join(", ")}] but got [${actualTools.join(", ")}]`,
    );
  }

  // 2. Step Bounds Assertion
  const minSteps = fixture.expected.minSteps;
  const maxSteps = fixture.expected.maxSteps;
  let stepsWithinBounds = true;

  if (minSteps !== undefined && result.steps < minSteps) {
    stepsWithinBounds = false;
    failures.push(`Step count ${result.steps} is less than minSteps ${minSteps}`);
  }
  if (maxSteps !== undefined && result.steps > maxSteps) {
    stepsWithinBounds = false;
    failures.push(`Step count ${result.steps} exceeds maxSteps ${maxSteps}`);
  }

  // 3. Termination Reason Assertion
  const expectedReason = fixture.expected.expectedTerminationReason ?? "completed";
  const terminationReasonMatched = result.terminationReason === expectedReason;
  if (!terminationReasonMatched) {
    failures.push(
      `Termination reason mismatch: expected "${expectedReason}" but got "${result.terminationReason}"`,
    );
  }

  // 4. Content Pattern Assertion
  let contentMatched = true;
  if (fixture.expected.contentPatterns && fixture.expected.contentPatterns.length > 0) {
    const text = result.content ?? "";
    for (const pat of fixture.expected.contentPatterns) {
      if (typeof pat === "string") {
        if (!text.toLowerCase().includes(pat.toLowerCase())) {
          contentMatched = false;
          failures.push(`Final content does not contain expected substring "${pat}"`);
        }
      } else if (pat instanceof RegExp) {
        if (!pat.test(text)) {
          contentMatched = false;
          failures.push(`Final content does not match expected regex ${pat}`);
        }
      }
    }
  }

  // 5. Argument Assertions
  if (fixture.expected.argumentAssertions) {
    let assertIdx = 0;
    for (const inv of toolInvocations) {
      const assertion = fixture.expected.argumentAssertions[assertIdx];
      if (assertion && assertion.toolName === inv.name) {
        try {
          const outcome = assertion.assert(inv.args);
          if (outcome === false || typeof outcome === "string") {
            const errStr =
              typeof outcome === "string"
                ? outcome
                : `Argument check failed for tool "${inv.name}" at step ${inv.step}`;
            argumentErrors.push(errStr);
            failures.push(errStr);
          }
        } catch (err) {
          const errStr = `Argument check threw for "${inv.name}": ${err instanceof Error ? err.message : String(err)}`;
          argumentErrors.push(errStr);
          failures.push(errStr);
        }
        assertIdx++;
      }
    }

    if (assertIdx < fixture.expected.argumentAssertions.length) {
      failures.push(
        `Only ${assertIdx} of ${fixture.expected.argumentAssertions.length} expected tool argument assertions were reached.`,
      );
    }
  }

  return {
    fixtureId: fixture.id,
    name: fixture.name,
    passed: failures.length === 0,
    actualTools,
    expectedTools,
    toolsMatched,
    actualSteps: result.steps,
    stepsWithinBounds,
    terminationReasonMatched,
    actualTerminationReason: result.terminationReason,
    expectedTerminationReason: expectedReason,
    contentMatched,
    argumentErrors,
    failures,
    result,
    events,
  };
}

/**
 * Creates default hermetic registry and executor for a given agent type.
 */
export function createHermeticTestEnvironment(agentType: "gateway" | "gmail-assistant"): {
  registry: ToolRegistry;
  executor: ToolExecutor;
} {
  const registry = new ToolRegistry();

  if (agentType === "gateway") {
    const mockGatewayClient = new GatewayClient({
      baseUrl: "http://localhost:8000",
      apiKey: "test-gateway-key",
      fetchImpl: (async (url: string | URL | Request) => {
        const sUrl = String(url);
        if (sUrl.includes("/health")) {
          return new Response(
            JSON.stringify({
              ready: { ok: true, status: 200 },
              worker: { ok: true, status: 200 },
              celery: { ok: true, status: 200 },
              degraded: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (sUrl.includes("/gateway-requests/by-hash")) {
          return new Response(
            JSON.stringify({
              request_id: "af-trace-101",
              exact_hash: "0a1b2c3d4e5f",
              model: "openai/gpt-oss-20b",
              latency_ms: 120,
              cached: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (sUrl.includes("/gateway-requests")) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  request_id: "af-trace-101",
                  exact_hash: "0a1b2c3d4e5f",
                  model: "openai/gpt-oss-20b",
                  latency_ms: 850,
                  cached: false,
                },
              ],
              total: 1,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (sUrl.includes("/analytics/dashboard")) {
          return new Response(
            JSON.stringify({
              total_requests: 1500,
              cache_hits: 1200,
              hit_rate: 0.8,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (sUrl.includes("/analytics/latency")) {
          return new Response(
            JSON.stringify({
              p50_ms: 45,
              p95_ms: 180,
              p99_ms: 350,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });

    for (const tool of createGatewayDiagnosticTools(mockGatewayClient)) {
      registry.register(tool);
    }
  } else {
    const mockGmailClient = new GmailClient({
      accessToken: "mock-token",
      fetchImpl: (async (url: string | URL | Request) => {
        const sUrl = String(url);
        if (sUrl.includes("/messages?")) {
          return new Response(
            JSON.stringify({
              messages: [{ id: "msg-inv-99", threadId: "th-inv-99" }],
              resultSizeEstimate: 1,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (sUrl.includes("/messages/msg-inv-99")) {
          return new Response(
            JSON.stringify({
              id: "msg-inv-99",
              threadId: "th-inv-99",
              labelIds: ["INBOX", "UNREAD"],
              snippet: "Invoice #1042 for cloud services",
              payload: {
                headers: [
                  { name: "Subject", value: "Invoice #1042 Due" },
                  { name: "From", value: "billing@acme.corp" },
                  { name: "Date", value: "2026-11-15T10:00:00Z" },
                ],
                body: {
                  data: Buffer.from("Invoice amount: $120.00", "utf-8").toString("base64url"),
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (sUrl.includes("/labels")) {
          return new Response(
            JSON.stringify({
              labels: [{ id: "INBOX", name: "INBOX", type: "system" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ id: "msg-inv-99", labelIds: ["INBOX"] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });

    for (const tool of createGmailAssistantTools(mockGmailClient)) {
      registry.register(tool);
    }
  }

  const executor = new ToolExecutor(registry, 10_000);
  return { registry, executor };
}

/**
 * Runs a single trajectory fixture through ReplayLlm and asserts its execution trace.
 */
export async function runTrajectoryFixture(
  fixture: TrajectoryFixture,
  options?: {
    registry?: ToolRegistry;
    executor?: ToolExecutor;
  },
): Promise<TrajectoryAssertionResult> {
  const env =
    options?.registry && options?.executor
      ? { registry: options.registry, executor: options.executor }
      : createHermeticTestEnvironment(fixture.agent);

  const llm = new ReplayLlm(fixture.turns);
  const events: RunEvent[] = [];
  const toolInvocations: Array<{ step: number; name: string; args: Record<string, unknown> }> = [];

  let currentStep = 0;
  const result = await runAgent(fixture.userPrompt, {
    llm,
    registry: env.registry,
    executor: env.executor,
    systemPrompt: `You are ${fixture.agent}.`,
    model: "replay-model",
    onEvent: (event) => {
      events.push(event);
      if (event.type === "llm_call") {
        currentStep = event.step;
      } else if (event.type === "tool_call") {
        const lastResp = llm.responses[llm.responses.length - 1];
        const tc = lastResp?.message.tool_calls?.find((c) => c.function.name === event.name);
        let parsedArgs: Record<string, unknown> = {};
        if (tc) {
          try {
            parsedArgs = JSON.parse(tc.function.arguments) as Record<string, unknown>;
          } catch {
            // Unparseable recorded arguments stay `{}`; the assertion reports the miss.
          }
        }
        toolInvocations.push({ step: currentStep, name: event.name, args: parsedArgs });
      }
    },
  });

  return assertTrajectory(fixture, result, events, toolInvocations);
}

/**
 * Runs a suite of trajectory fixtures and compiles an aggregated report.
 */
export async function runTrajectorySuite(
  fixtures: TrajectoryFixture[],
): Promise<TrajectorySuiteReport> {
  const startedAt = Date.now();
  const results: TrajectoryAssertionResult[] = [];
  let passedCount = 0;

  for (const f of fixtures) {
    const res = await runTrajectoryFixture(f);
    results.push(res);
    if (res.passed) passedCount++;
  }

  const total = fixtures.length;
  return {
    total,
    passed: passedCount,
    failed: total - passedCount,
    passRate: total > 0 ? passedCount / total : 1.0,
    results,
    durationMs: Date.now() - startedAt,
  };
}
