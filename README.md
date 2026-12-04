# agent-forge

Agent Forge is an agent framework with a built-in execution harness, written in
TypeScript for Node 20+. It runs agents against any OpenAI-compatible LLM
endpoint, with **Echo Gate** (`http://localhost:8000`) as the current
reference gateway.

**Status: M0–M6 shipped** — config, tool system, gateway client, LLM client,
agent loop, run tracing, the full nine-tool read-only gateway diagnostics
catalog, the Gmail assistant (triage, labeling, rollback, daemon), evaluations,
and the embedded Studio control plane are all in the tree. See
[ROADMAP.md](./ROADMAP.md) for milestone status and
[docs/limitations.md](./docs/limitations.md) for known boundaries.

## What it gives you

Three layers plus an entry point:

| Layer | Verb | Owns |
| --- | --- | --- |
| **Agent** (definition) | Create | Identity, instructions/objectives, model + generation settings, tool declarations & permissions, memory/knowledge config, reusable definitions |
| **AgentRuntime** | Execute | Reasoning/action loop, LLM requests through the configured gateway, tool execution & result handling, context assembly, stop conditions / iteration limits / timeouts |
| **AgentHarness** | Control | Tool permission enforcement, budgets, tracing/events/audit logs, retries & failure handling, fixtures, evaluations, reproducibility |
| **AgentRunner** | — | Public entry point that brings them together |

Guiding principles:

- **Harness first, agents second.** The runtime is provider-agnostic; the
  configured gateway's specifics (`cache_info`, `service_name`, exact hashes)
  live in an adapter layer (`src/core/gateway/`, `src/tools/gateway/`, and the
  agent wiring in `src/agents/gmail-assistant/agent.ts`). Echo Gate is the
  current first target.
- **Read-only before mutating.** The gateway diagnostics catalog is strictly
  read-only. The Gmail
  assistant's mutating tools (`create_label`, `apply_label`, `mark_email_read`,
  `mark_email_unread`) declare `mutating: true` and run behind an approval gate
  and a per-run mutation budget.
- **Deterministic tool boundaries, probabilistic reasoning.** Tool schemas and
  outputs are strictly typed; the model's tool choice is what we evaluate.

## Core capabilities

- **Tool registry and schema derivation:** Type-safe tool definitions (`defineTool`) with OpenAI parameter schema generation.
- **Never-throwing tool execution:** Bounded tool execution returning structured `ToolOutcome` objects without throwing.
- **OpenAI-compatible LLM client:** Chat completion transport with effective-model read-back, request ID minting (`af-<uuid>`), and gateway metadata capture.
- **Agent reasoning loop:** Multi-turn tool execution loop with priority stop conditions (final answer, abort, token budget, max steps).
- **Gateway client transport:** HTTP transport adapter for the configured gateway with API key injection, `Retry-After` extraction for callers, and a typed error taxonomy. Currently wired to Echo Gate.
- **Environment configuration validation:** Strict Zod schema validating and aggregating environment configuration.
- **Run tracing and cost accounting:** JSONL run records capturing per-step latency, token usage, `cache_info`, and estimated cost.
- **Gateway diagnostics toolset:** Read-only tools over gateway traces, analytics dashboards, latency reports, LLM usage/spend rows, and cache-retrieval/rerank diagnostics.
- **Gmail assistant agent:** Batch triage workflow with deterministic safety policy, label management, and rollback.
- **Mutating-tool approval gates:** `ToolApprovalHandler` review plus per-run mutation budgets for write-capable tools.
- **Embedded Studio control plane:** Local web dashboard for triage runs, approval review, scheduling, and trace inspection, with opt-in shared-token authentication (`STUDIO_AUTH_TOKEN`).
- **Trajectory evaluations:** Deterministic fixture replay asserting tool sequences and arguments without live network I/O.
- **Tenant-isolated SQLite audit store:** Per-tenant triage state with message deduplication, checkpoints, and event persistence.
- **Continuous daemon runner:** Interval or five-field cron scheduling with exponential backoff, tenant lockfile, and cooperative shutdown.

## Quickstart

```bash
npm install

cp .env.example .env        # then set GATEWAY_API_KEY
npm test                    # hermetic tests — no gateway needed
npm run smoke               # live single-turn probe; needs a running gateway
```

Set `GATEWAY_URL` / `GATEWAY_API_KEY` (and adjust `GATEWAY_API_KEY` provisioning
per [docs/getting-started.md](./docs/getting-started.md)). Full variable
reference: [CONFIGURATION.md](./CONFIGURATION.md).

## Repository layout

```
src/
  core/            provider-agnostic runtime (types, config, loop, tools, errors)
    gateway/       typed HTTP client (transport adapter for the configured gateway)
    tools/         registry + executor (approval gates, mutation budget)
    tracing/       run records, AgentEvent stream, correlation, cost estimation
    llm-client.ts  OpenAI-compatible chat client
    agent-loop.ts  the tool-calling loop
  agents/
    gmail-assistant/ triage workflow, policy, labels, rollback, daemon, storage
  tools/
    gateway/       diagnostics catalog for the configured gateway (health, traces, analytics, retrieval)
    gmail/         Gmail API client + read/mutating tools
  server/          embedded Studio control plane + dashboard
  evals/           classification and trajectory evaluation harness
scripts/           CLI entry points (studio, daemon, evals, rollback, coverage gate)
tests/             hermetic vitest suites (mock fetch / fake LLM)
docs/              topical documentation, ADRs, capability evidence
examples/          runnable examples index
```

## Documentation

| Document | Purpose |
| --- | --- |
| [ROADMAP.md](./ROADMAP.md) | Milestones M0–M6, status, open questions |
| [docs/limitations.md](./docs/limitations.md) | Known gaps, deferred capabilities, intentional boundaries |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | Layers, module responsibilities, identifier model, invariants |
| [CONFIGURATION.md](./CONFIGURATION.md) | Every environment variable, defaults, precedence |
| [DEVELOPMENT.md](./DEVELOPMENT.md) | Setup, scripts, ESM conventions, testing approach |
| [API_REFERENCE.md](./API_REFERENCE.md) | Public surface exported from `src/index.ts` |
| [SECURITY.md](./SECURITY.md) | Secrets, trust boundaries, tenant scoping, planned gates |
| [RELEASES.md](./RELEASES.md) | Versioning, release process, publish checklist |
| [CONTRIBUTING.md](./CONTRIBUTING.md) | How to change this repo |
| [AGENTS.md](./AGENTS.md) | Working rules for AI coding agents in this repo |
| [CHANGELOG.md](./CHANGELOG.md) | Notable changes per version |
| [docs/visual-architecture-guide.md](./docs/visual-architecture-guide.md) | Visual flowcharts, diagrams, and mental model guide |
| [docs/getting-started.md](./docs/getting-started.md) | Install → configure → first run |
| [docs/concepts.md](./docs/concepts.md) | Runs, steps, tools, budgets, stop conditions |
| [docs/authentication.md](./docs/authentication.md) | API keys, tenants, RLS, identity gotchas |
| [docs/caching.md](./docs/caching.md) | Exact/semantic cache, `cache_info`, tool-turn bypass |
| [docs/token-accounting.md](./docs/token-accounting.md) | Usage tracking, budgets, reasoning-model traps |
| [docs/rate-limiting.md](./docs/rate-limiting.md) | Quota rules, 429s, Retry-After, timeouts |
| [docs/analytics.md](./docs/analytics.md) | Gateway analytics + run records (M3) |
| [docs/deployment.md](./docs/deployment.md) | Runtime requirements, build output, operational prereqs |
| [docs/troubleshooting.md](./docs/troubleshooting.md) | Error taxonomy and known failure modes |
| [docs/faq.md](./docs/faq.md) | Short answers to recurring design questions |
| [docs/adr/](./docs/adr/) | Architecture decision records |
| [examples/](./examples/README.md) | Runnable examples index |

## License

[MIT](./LICENSE)
