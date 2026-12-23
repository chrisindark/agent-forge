import dotenv from "dotenv";
import { resolve } from "node:path";
import { loadConfig } from "../src/core/config.js";
import { createGmailAssistantAgent } from "../src/agents/gmail-assistant/agent.js";
import { RunTracer } from "../src/core/tracing/run-tracer.js";

dotenv.config({ path: resolve(import.meta.dirname, "../.env") });

async function main() {
  const config = loadConfig();

  // Run agent with complete event tracing and persistence
  const tracer = new RunTracer();
  const traceSink = tracer.createSink();
  const agent = createGmailAssistantAgent({ config });
  const result = await agent.run(
    "Check the latest unread email in my inbox, summarize what it is about, and tell me if any action is needed.",
    {
      onEvent: (event) => {
        traceSink(event);
        switch (event.type) {
          case "run_started":
            console.log(`[Run Started] ID: ${event.runId}`);
            break;
          case "llm_call":
            console.log(
              `[LLM] Step ${event.step} (${event.model}) - ${event.latencyMs}ms, ${event.usage.total_tokens} tokens`,
            );
            break;
          case "tool_call":
            console.log(
              `[Tool] ${event.name} -> ${event.ok ? "ok" : "FAILED"} (${event.durationMs}ms)${event.error ? ` [${event.error}]` : ""}`,
            );
            break;
          case "run_finished":
            console.log(
              `[Run Finished] ok=${event.ok}, steps=${event.steps}, tokens=${event.usage.total_tokens}${event.error ? ` - Error: ${event.error}` : ""}`,
            );
            break;
        }
      },
    },
  );

  // Inspect final outcome
  if (!result.ok) {
    console.error(`Agent run failed: ${result.error}`);
    process.exitCode = 1;
    return;
  }

  console.log("Agent response: ", result.content);
}

main().catch(console.error);
