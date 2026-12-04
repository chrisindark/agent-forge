---
name: add-agent
description: Standard operating procedure for defining, wiring, and testing new autonomous agents in Agent Forge following the canonical agent factory pattern.
---

# Authoring Agents in Agent Forge

Adding a new agent in Agent Forge involves defining the system prompt, assembling its tool catalog, and exposing a factory function following the canonical `GmailAssistantAgent` pattern.

## 1. Directory Structure

Create a dedicated directory in `src/agents/<agent-name>/`:

```text
src/agents/<agent-name>/
├── prompt.ts    # System prompt and domain instructions
├── tools.ts     # Tool binding factory
├── agent.ts     # Factory function (create<Name>Agent) and runner wiring
└── index.ts     # Barrel export
```

## 2. Agent Composition Pattern

### A. System Prompt (`prompt.ts`)
Define the agent's identity, operational constraints, and formatting requirements:

```ts
export const MY_AGENT_SYSTEM_PROMPT = `
You are a specialized agent responsible for...
Guidelines:
1. Always check diagnostics before taking action.
2. Provide concise, structured markdown answers.
`.trim();
```

### B. Tool Factory (`tools.ts`)
Assemble and return the array of `ToolDef` objects available to this agent:

```ts
import type { ToolDef } from "../../core/types.js";
import { createMyTool } from "../../tools/my-domain/tool.js";

export function createMyAgentTools(client: SomeClient): ToolDef[] {
  return [createMyTool(client)];
}
```

### C. Agent Factory (`agent.ts`)
Wire together config, clients, registry, executor, and the core `runAgent` loop:

```ts
import type { AppConfig } from "../../core/config.js";
import { runAgent } from "../../core/agent-loop.js";
import { LlmClient } from "../../core/llm-client.js";
import { ToolExecutor } from "../../core/tools/executor.js";
import { ToolRegistry } from "../../core/tools/registry.js";
import type { AgentResult, RunEvent } from "../../core/types.js";
import { MY_AGENT_SYSTEM_PROMPT } from "./prompt.js";
import { createMyAgentTools } from "./tools.js";

export interface CreateMyAgentOptions {
  config: AppConfig;
  fetchImpl?: typeof fetch;
}

export function createMyAgent(opts: CreateMyAgentOptions) {
  const { config } = opts;
  const registry = new ToolRegistry();
  for (const tool of createMyAgentTools(/* client */)) {
    registry.register(tool);
  }
  const executor = new ToolExecutor(registry, config.TOOL_TIMEOUT_MS);
  const llm = new LlmClient({
    baseUrl: config.GATEWAY_URL,
    apiKey: config.GATEWAY_API_KEY,
    fetchImpl: opts.fetchImpl,
  });

  return {
    systemPrompt: MY_AGENT_SYSTEM_PROMPT,
    registry,
    run: (message: string, runOpts?: { signal?: AbortSignal; onEvent?: (event: RunEvent) => void }): Promise<AgentResult> => {
      return runAgent({
        llm,
        executor,
        model: config.DEFAULT_MODEL,
        systemPrompt: MY_AGENT_SYSTEM_PROMPT,
        userMessage: message,
        maxSteps: config.MAX_STEPS,
        signal: runOpts?.signal,
        onEvent: runOpts?.onEvent,
      });
    },
  };
}
```

## 3. Invariants & Rules

- **Pure Runtime**: Keep gateway- or provider-specific headers and payload extras inside `agent.ts`, never inside `src/core/`.
- **Relative Imports**: All relative import specifiers must end in `.js` (strict ESM / NodeNext).
- **Public Surface**: Export the new agent in `src/index.ts` and document its factory in `API_REFERENCE.md`.

## 4. Verification

Create hermetic test coverage in `tests/<agent-name>.test.ts` using injected `fetchImpl`:

```bash
npm test tests/<agent-name>.test.ts
npm run typecheck
npm run build
```
