/**
 * Smoke test (hermetic): single-turn completion against a mocked OpenAI-compatible endpoint.
 * Live version: `npm run smoke`.
 */
import { describe, expect, it, vi } from "vitest";
import { LlmClient } from "../src/core/llm-client.js";
import { loadConfig } from "../src/core/config.js";

function mockFetch(): typeof fetch {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/v1/chat/completions")) {
      return new Response(
        JSON.stringify({
          model: "qwen2.5:3b",
          choices: [
            {
              message: { role: "assistant", content: "pong" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
        }),
        { status: 200, headers: { "X-Cache": "MISS" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("smoke (hermetic)", () => {
  it("loads config with defaults", () => {
    const cfg = loadConfig({});
    expect(cfg.LLM_BASE_URL).toBe("http://127.0.0.1:11434");
    expect(cfg.AGENT_MODEL).toBe("qwen2.5:3b");
  });

  it("completes a single-turn chat completion and reads the effective model back", async () => {
    const cfg = loadConfig({});
    const llm = new LlmClient({
      baseUrl: cfg.LLM_BASE_URL,
      authType: cfg.LLM_AUTH_TYPE,
      chatCompletionsPath: cfg.LLM_CHAT_COMPLETIONS_PATH,
      fetchImpl: mockFetch(),
    });
    const res = await llm.chat({
      model: cfg.AGENT_MODEL,
      messages: [{ role: "user", content: "Reply with exactly: pong" }],
      temperature: cfg.TEMPERATURE,
      maxTokens: cfg.MAX_TOKENS,
    });
    expect(res.model).toBe("qwen2.5:3b");
    expect(res.message.content).toBe("pong");
    expect(res.xCache).toBe("MISS");
  });
});
