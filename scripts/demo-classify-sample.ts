import dotenv from "dotenv";
import { resolve } from "node:path";
import { loadConfig } from "../src/core/config.js";
import { createGmailAssistantAgent } from "../src/agents/gmail-assistant/agent.js";

dotenv.config({ path: resolve(import.meta.dirname, "../.env") });

async function main() {
  const config = loadConfig();

  const agent = createGmailAssistantAgent({ config });
  const result = await agent.classify([
    {
      id: "msg-123",
      from: "billing@aws.amazon.com",
      subject: "Your AWS invoice for October is ready",
      snippet: "Your AWS bill of $42.15 is due on Nov 15. Please review your account statement.",
    },
  ]);

  console.log("Classification result:", result.classifications);
  console.log("Classification steps:", result.steps);
  console.log("Classification usage:", result.usage);
  console.log("Classification error:", result.error);
}

main().catch(console.error);
