/**
 * Smoke test: single-turn chat completion against the configured OpenAI-compatible LLM endpoint.
 *
 *   npm run smoke
 *
 * Fails fast with a readable message when the endpoint is not reachable.
 */
import "dotenv/config";
import { loadConfig } from "./core/config.js";
import { GatewayError } from "./core/errors.js";

async function main(): Promise<void> {
  const config = loadConfig();

  console.log(`→ llm:     ${config.LLM_BASE_URL}${config.LLM_CHAT_COMPLETIONS_PATH}`);
  console.log(`→ model:   ${config.AGENT_PROVIDER}/${config.AGENT_MODEL}`);
  console.log(`→ auth:    ${config.LLM_AUTH_TYPE}`);

  const startedAt = Date.now();
  const llmHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Request-ID": "smoke-single-turn",
  };
  if (config.LLM_AUTH_TYPE === "x-api-key") llmHeaders["X-API-Key"] = config.LLM_API_KEY;
  if (config.LLM_AUTH_TYPE === "bearer")
    llmHeaders["Authorization"] = `Bearer ${config.LLM_API_KEY}`;

  const llmBody: Record<string, unknown> = {
    model: config.AGENT_MODEL,
    messages: [{ role: "user", content: "Reply with exactly: pong" }],
    temperature: config.TEMPERATURE,
    max_tokens: config.MAX_TOKENS,
  };
  if (config.AGENT_PROVIDER && config.LLM_SEND_SERVICE_NAME === "true") {
    llmBody.service_name = config.AGENT_PROVIDER;
  }

  let res: Response;
  try {
    res = await fetch(`${config.LLM_BASE_URL}${config.LLM_CHAT_COMPLETIONS_PATH}`, {
      method: "POST",
      headers: llmHeaders,
      body: JSON.stringify(llmBody),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (err) {
    throw new GatewayError({
      message: `LLM endpoint unreachable: ${(err as Error).message}`,
      status: 0,
      kind: "network",
      cause: err,
    });
  }

  if (!res.ok) {
    throw new GatewayError({
      message: `Single-turn completion returned ${res.status}`,
      status: res.status,
      detail: await res.text().catch(() => undefined),
    });
  }

  const body = (await res.json()) as {
    model?: string;
    choices?: { message?: { content?: string } }[];
    usage?: { total_tokens?: number };
  };
  const content = body.choices?.[0]?.message?.content ?? "(no content)";
  console.log(
    `✓ single-turn in ${Date.now() - startedAt}ms (effective model: ${body.model ?? "?"})`,
  );
  console.log(`  ${content}`);
  console.log("\nSmoke test passed.");
}

main().catch((err: unknown) => {
  console.error("\nSmoke test FAILED");
  if (err instanceof GatewayError) {
    console.error(`  ${err.message}`);
    if (err.status === 0) {
      console.error(
        `  → Is the configured LLM endpoint reachable at ${process.env.LLM_BASE_URL ?? process.env.GATEWAY_URL ?? "http://127.0.0.1:11434"}?`,
      );
    }
    if (err.detail) console.error(`  detail: ${String(err.detail).slice(0, 500)}`);
  } else if (err instanceof Error) {
    console.error(`  ${err.message}`);
  } else {
    console.error(String(err));
  }
  process.exitCode = 1;
});
