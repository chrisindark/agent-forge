import dotenv from "dotenv";
import { resolve } from "node:path";
import { loadConfig } from "../src/core/config.js";
import { createGmailAssistantAgent } from "../src/agents/gmail-assistant/agent.js";
import { GatewayClient } from "../src/core/gateway/gateway-client.js";

dotenv.config({ path: resolve(import.meta.dirname, "../.env") });

async function main() {
  const config = loadConfig();
  // 1. Optional fast pre-flight check before invoking the LLM
  const gateway = new GatewayClient({
    baseUrl: config.GATEWAY_URL,
    apiKey: config.GATEWAY_API_KEY,
    timeoutMs: 3000,
  });
  const health = await gateway.health().catch(() => null);
  if (!health || health.degraded.includes("ready")) {
    console.error(
      `\n[Error] Echo Gate is unreachable at ${config.GATEWAY_URL}.`,
    );
    console.error("Please verify that Echo Gate is running.\n");
    process.exitCode = 1;
    return;
  }

  const agent = createGmailAssistantAgent({ config });
  const result = await agent.classify([
    {
      id: "msg-123",
      from: "billing@aws.amazon.com",
      subject: "Your AWS invoice for October is ready",
      snippet:
        "Your AWS bill of $42.15 is due on Nov 15. Please review your account statement.",
    },
  ]);

  console.log("Classification result:", result.classifications);
  console.log("Classification steps:", result.steps);
  console.log("Classification usage:", result.usage);
  console.log("Classification error:", result.error);
}

main().catch(console.error);
