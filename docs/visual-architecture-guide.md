# Visual Architecture & Mental Model Guide

This guide breaks down **Agent Forge** into visual diagrams, flowcharts, and plain-English concepts so that contributors, operators, and project owners can understand how each part fits together, spot regressions or gaps when reviewing code, and steer the project without needing to decipher low-level TypeScript implementations.

---

## 1. The Real-World Mental Model: The Foreman & Specialist

If you strip away the framework jargon, Agent Forge operates like a **General Contractor / Operations Office**:

```
 ┌───────────────────────────────────────────────────────────────┐
 │                       THE PROJECT OWNER                       │
 │                    (User Prompt / Question)                   │
 └───────────────────────────────┬───────────────────────────────┘
                                 │
                                 ▼
 ┌───────────────────────────────────────────────────────────────┐
 │             THE FOREMAN (Agent Loop / Harness)                │
 │  • Enforces budget ($/tokens)    • Counts steps (max 8)       │
 │  • Enforces safety guardrails    • Gives tasks to workers     │
 └─────────────────┬───────────────────────────┬─────────────────┘
                   │                           │
                   ▼                           ▼
 ┌──────────────────────────────────┐ ┌──────────────────────────┐
 │    THE BRAIN (LLM / Groq API)    │ │   THE TOOLKIT (Executor) │
 │  • Thinks & decides what to do   │ │  • Safe tools that never │
 │  • "I need to check the configured gateway" │ │    crash the whole site  │
 └──────────────────────────────────┘ └─────────────┬────────────┘
                                                    │
                                                    ▼
                                      ┌──────────────────────────┐
                                      │  TARGET (configured gateway API)  │
                                      │  • Health check, traces  │
                                      └──────────────────────────┘
```

- **The Foreman (`src/core/agent-loop.ts`)**: Manages the job. It watches the clock, accounts for token usage, verifies step limits, and passes messages back and forth.
- **The Brain (`src/core/llm-client.ts` calling Groq/GPT)**: Does the reasoning. It does *not* touch databases or servers directly; it only reads transcripts and emits requests: *"To answer this, I need to call tool X with arguments Y"*.
- **The Safe Toolkit (`src/core/tools/`)**: Executes the actions requested by the Brain. If a tool fails (e.g. server down or bad input), it handles the error cleanly and reports back: *"Tool failed because of Z"*, allowing the Brain to adjust.
- **The Specialist / Agent (`src/agents/gmail-assistant/`)**: A personality profile and toolkit bundle. "Gmail Assistant" is the shipped agent; the gateway diagnostics catalog is its toolkit-only counterpart.

---

## 2. Big-Picture Architecture: How the Modules Connect

The system is strictly separated into three layers so the core engine stays independent of any specific model provider or server API:

```mermaid
flowchart TD
    subgraph UI_CLI["Entry Points (How runs start)"]
        CLI["CLI / Smoke Test (src/smoke.ts)"]
        AppCode["External Consumer (src/index.ts)"]
    end

    subgraph AGENTS["Agent Layer (The Specialists)"]
        GmailAgent["Gmail Assistant Agent (src/agents/gmail-assistant/agent.ts)"]
        GmailPrompt["System Prompt: Rules & Persona (src/agents/gmail-assistant/prompt.ts)"]
        GmailTools["Tool Bindings (src/agents/gmail-assistant/tools.ts)"]
    end

    subgraph CORE["Agent Core (Provider-Agnostic Engine)"]
        Loop["Agent Loop (src/core/agent-loop.ts)"]
        Registry["Tool Registry (src/core/tools/registry.ts)"]
        Executor["Tool Executor (src/core/tools/executor.ts)"]
        LlmClient["LLM Client (src/core/llm-client.ts)"]
        Config["Config Validator (src/core/config.ts)"]
        Errors["Error Classifier (src/core/errors.ts)"]
    end

    subgraph ADAPTERS["Adapters & External Tools"]
        GateClient["Gateway Client (src/core/gateway/gateway-client.ts)"]
        HealthTool["Gateway Health Tool (src/tools/gateway/health.ts)"]
        FutureTools["Planned M2 Tools (Traces, Latency, Cache)"]
    end

    subgraph EXTERNAL["External Infrastructure"]
        ConfiguredGateway["Configured Gateway (e.g. a compatible gateway, Port 8000)"]
        LLMProvider["LLM Provider (Groq / gpt-oss-20b)"]
    end

    CLI --> GmailAgent
    AppCode --> GmailAgent
    GmailAgent --> GmailPrompt
    GmailAgent --> GmailTools
    GmailTools --> HealthTool
    GmailTools -.-> FutureTools

    GmailAgent --> Loop
    Loop --> Registry
    Loop --> Executor
    Loop --> LlmClient

    Executor --> HealthTool
    HealthTool --> GateClient
    LlmClient --> GateClient
    GateClient --> ConfiguredGateway
    ConfiguredGateway --> LLMProvider
```

---

## 3. The Lifecycle of an Agent Run (Sequence Flow)

When an agent is asked a question (e.g. *"Is the gateway healthy?"*), this exact step-by-step cycle occurs:

```mermaid
sequenceDiagram
    autonumber
    actor User as User / Caller
    participant Loop as Agent Loop (runAgent)
    participant LLM as LlmClient (Groq)
    participant Exec as ToolExecutor
    participant Tool as Tool (e.g. gateway_health)
    participant Gateway as Configured Gateway API

    User->>Loop: run("Is the configured gateway healthy?")
    Loop->>Loop: Initialize transcript [SystemPrompt, UserMessage]

    rect rgb(240, 248, 255)
        note over Loop,LLM: Step 1: Brain Thinking
        Loop->>LLM: chat(messages, available_tools)
        LLM-->>Loop: Response: "Call tool 'gateway_health' with {}"
    end

    rect rgb(255, 250, 240)
        note over Loop,Gateway: Step 2: Tool Execution (Safe Sandbox)
        Loop->>Exec: run(toolCall: "gateway_health")
        Exec->>Exec: Validate arguments with Zod schema
        Exec->>Tool: handler(args, context)
        Tool->>Gateway: GET /api/v1/health/ready
        Gateway-->>Tool: 200 OK {"status": "ok"}
        Tool-->>Exec: Return {ready: true}
        Exec-->>Loop: ToolOutcome: {ok: true, result: {ready: true}}
    end

    Loop->>Loop: Append tool result to transcript
    Loop->>Loop: Check tokens & step counter

    rect rgb(240, 248, 255)
        note over Loop,LLM: Step 3: Synthesis
        Loop->>LLM: chat(messages + tool_result)
        LLM-->>Loop: Response: "Yes, the configured gateway is healthy and ready." (No tool calls)
    end

    Loop-->>User: AgentResult: {ok: true, content: "Yes, the configured gateway is healthy..."}
```

---

## 4. The Decision Engine: Loop Stop Conditions

The Foreman checks strict stop conditions at every cycle. Here is the decision tree inside `runAgent`:

```mermaid
flowchart TD
    Start(["Start runAgent(userMessage)"]) --> CheckAbort1{"Was Run Aborted?<br/>(AbortSignal)"}
    CheckAbort1 -- Yes --> FailAbort1["Fail: 'Run aborted before LLM call'"]
    CheckAbort1 -- No --> CallLLM["Call LLM via LlmClient.chat()"]

    CallLLM --> TrackUsage["Add token usage & emit 'llm_call' event"]
    TrackUsage --> HasTools{"Did LLM request<br/>any tool calls?"}

    HasTools -- "No (Final Answer)" --> SuccessDone(["Success: Return content to user"])

    HasTools -- "Yes" --> ForEachTool["For each tool_call..."]
    ForEachTool --> CheckAbort2{"Aborted during tools?"}
    CheckAbort2 -- Yes --> FailAbort2["Fail: 'Run aborted during tool execution'"]
    CheckAbort2 -- No --> ExecTool["ToolExecutor.run(call)"]

    ExecTool --> PushToolMsg["Push result to transcript<br/>(Even errors are pushed as results!)"]
    PushToolMsg --> MoreTools{"More tool calls in this turn?"}
    MoreTools -- Yes --> ForEachTool
    MoreTools -- No --> CheckBudget{"Usage > budgetTokens?<br/>(Default: 50,000)"}

    CheckBudget -- Yes --> FailBudget["Fail: 'Token budget exceeded'"]
    CheckBudget -- No --> StepCheck{"Step >= MAX_STEPS?<br/>(Default: 8)"}

    StepCheck -- Yes --> FailMaxSteps["Fail: 'MAX_STEPS exceeded without answer'"]
    StepCheck -- No --> NextStep["Increment step counter & loop again"]
    NextStep --> CheckAbort1
```

---

## 5. The "Never-Throw" Tool Safety Box

One of the most important architectural rules in Agent Forge ([ADR 0003](./adr/0003-tools-never-throw.md)) is: **Tools never crash the application**.

If a tool has bad arguments, times out, or the network dies, the engine wraps the issue into a structured outcome and hands it to the LLM so the LLM can apologize or adjust its strategy:

```mermaid
flowchart LR
    Call["Tool Call from LLM"] --> FindTool{"Tool registered in Registry?"}

    FindTool -- No --> E1["Error: 'unknown_tool'"]
    FindTool -- Yes --> ParseJSON{"Arguments valid JSON?"}

    ParseJSON -- No --> E2["Error: 'invalid_json'"]
    ParseJSON -- Yes --> ZodVal{"Passes Zod Schema?"}

    ZodVal -- No --> E3["Error: 'invalid_arguments'"]
    ZodVal -- Yes --> TimeoutCheck{"Executes within timeout?<br/>(Default: 10s)"}

    TimeoutCheck -- Timed Out --> E4["Error: 'timeout'"]
    TimeoutCheck -- Crashed --> E5["Error: 'tool_error'"]
    TimeoutCheck -- Success --> S["Success: {ok: true, result}"]

    E1 --> Outcome["Wrap in ToolOutcome<br/>{ok: false, error: {code, message}}"]
    E2 --> Outcome
    E3 --> Outcome
    E4 --> Outcome
    E5 --> Outcome
    S --> Outcome

    Outcome --> Transcript["Pushed into Message History:<br/>LLM reads the outcome and adapts!"]
```

---

## 6. Anatomy of an Agent: How to Create Future Agents

The runtime is intentionally designed so creating a new agent requires **zero changes to the core**:

```mermaid
flowchart TD
    subgraph AgentForge["Reusable Agent Forge Engine"]
        EngineLoop["runAgent()"]
        EngineExec["ToolExecutor"]
        EngineReg["ToolRegistry"]
        EngineLLM["LlmClient"]
    end

    subgraph GmailAssistantAgent["Agent 1: Gmail Assistant (Inbox Triage)"]
        P1["Prompt: 'You triage an inbox and propose labels'"]
        T1["Tools: list_emails, get_email, labels, read status"]
    end

    subgraph FutureAgent["Agent 2: (Example: Code Reviewer or SQL Agent)"]
        P2["Prompt: 'You are a database auditor...'"]
        T2["Tools: query_db, explain_plan, check_schema"]
    end

    P1 & T1 --> GmailAssistantAgentDef["createGmailAssistantAgent()"]
    P2 & T2 --> FutureAgentDef["createSqlAgent()"]

    GmailAssistantAgentDef --> EngineLoop
    FutureAgentDef --> EngineLoop
```

To create a new agent in the future, you only ever need two things:
1. A **System Prompt** defining its persona, boundaries, and rules.
2. A **List of Tools** it is allowed to use.

---

## 7. Quality Inspection Checklist (How to spot issues without being a tech expert)

Whenever you merge code or review automated pull requests, follow this 3-step checklist to ensure code quality:

### Step 1: Run the 3 Golden Terminal Commands
Open your terminal in the repo and run:
```bash
npm run typecheck   # Verifies all types and connections are valid
npm test            # Runs all 302 hermetic unit tests
npm run build       # Confirms TypeScript compiles cleanly to dist/
```
*Rule*: If any of these fail, **do not merge**.

### Step 2: The 5 Non-Negotiable Invariant Rules
Check if any of these rules have been violated:
1. **Never throw in tools**: Did a tool use `throw new Error()` inside the agent loop? It must return a structured outcome instead.
2. **File extensions**: All relative imports in TypeScript source files must end in `.js` (e.g. `import { foo } from "./foo.js"`).
3. **Core purity**: Did someone put gateway-specific code (like `session_id`, `cache_info`, or custom headers) directly inside `src/core/types.ts`? It belongs only in adapters or agent wiring.
4. **Hermetic tests**: Do tests connect to the internet? Tests must use fake data (`fetchImpl`), keeping tests fast and reliable.
5. **Read-only v1**: Are there any tools that delete, update, or create API keys without approval? All v1 tools must remain read-only until Milestone 5.

### Step 3: Roadmap Progress Tracker
Track what exists today vs. what is on the roadmap:

| Component | Status | Where it lives in Code |
| :--- | :--- | :--- |
| **M0 Scaffold** (Config, Registry, Executor, Health Tool) | ✅ Ready | [src/core/config.ts](../src/core/config.ts), [src/core/tools/](../src/core/tools/registry.ts) |
| **M1 Loop & LLM Client** (Chat loop, LLM client) | ✅ Ready | [src/core/agent-loop.ts](../src/core/agent-loop.ts), [src/core/llm-client.ts](../src/core/llm-client.ts) |
| **M2 Full Read-Only Toolset** (Trace forensics, cache metrics, usage, retrieval) | ✅ Shipped — 9/9 tools | [src/tools/gateway/](../src/tools/gateway/) |
| **M3 Run Tracing & CLI** (JSONL log recorder, CLI command) | ⬜ Planned | Planned for `src/cli/` and run event sinks |
| **M4 Evals & CI** (Hermetic prompt replay benchmarks) | ⬜ Planned | Planned for test harness |
| **M5 Hardening & Mutating Tools** (Approval gates) | ⬜ Planned | Approval gate wrapper for write actions |

---

## 8. Key Code Files Index

For quick reference, here are the core files in the repository:

- **Loop Control**: [src/core/agent-loop.ts](../src/core/agent-loop.ts) — The brain-tool coordination loop.
- **LLM Communication**: [src/core/llm-client.ts](../src/core/llm-client.ts) — Speaks OpenAI format to the configured gateway/Groq.
- **Tool Sandbox**: [src/core/tools/executor.ts](../src/core/tools/executor.ts) — Safely parses, validates, and runs tools.
- **Tool Catalog**: [src/core/tools/registry.ts](../src/core/tools/registry.ts) — Translates tools to JSON schemas for the model.
- **Reference Agent**: [src/agents/gmail-assistant/agent.ts](../src/agents/gmail-assistant/agent.ts) — The shipped agent implementation.
- **Configuration**: [src/core/config.ts](../src/core/config.ts) — Environment variables and limits validation.
- **Roadmap & Milestones**: [ROADMAP.md](../ROADMAP.md) — Current state and future milestones.
- **Formal Architecture**: [ARCHITECTURE.md](../ARCHITECTURE.md) — Deep architectural specification and invariants.
