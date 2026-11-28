# Agent Forge Limitations & Known Boundaries

This document catalogs intentional architectural boundaries, deferred capabilities, and known gaps in Agent Forge. It serves as an anti-hallucination guardrail for coding agents.

## 1. Intentional Architectural Boundaries

### Provider- and Gateway-Agnostic Core
`src/core/` is strictly provider- and gateway-agnostic. No gateway-specific parameters (`cache_info`, `service_name`, exact hashes, or tenant headers) exist inside `src/core/types.ts` or core loop modules. Gateway specifics enter exclusively via `extraBody` and client options at the agent wiring layer (`src/agents/echo-ops/agent.ts`).

### Never-Throwing Tool Executor (ADR 0003)
`ToolExecutor.run` never throws exceptions to the caller. All failures (malformed inputs, schema mismatches, execution timeouts, abort signals, or tool runtime errors) are captured and returned as structured `ToolOutcome` objects.

### Strict ESM & NodeNext Import Convention (ADR 0001)
The project runs under `"type": "module"` with NodeNext resolution. Every relative import in `.ts` files must end with a `.js` extension (e.g., `import { foo } from "./foo.js"`). Extensionless relative imports or `.ts` extensions are prohibited and fail TypeScript compilation.

### Hermetic Test Suite
Tests in `tests/` are hermetic and perform zero live network I/O. All egress is mocked via `fetchImpl` or the `LlmLike` test interface. Live gateway verification belongs strictly to `npm run smoke`.

### Read-Only Tool Catalog
Tools are read-only by default. Mutating tools are strictly deferred to Milestone 5 (M5) and require an explicit human-in-the-loop approval gate and mutation budget.

### Event Persistence, Retention & Orphans
Every run's `AgentEvent` stream is persisted to the tenant DB (`run_events`) via the CLI (`--events=sqlite`, on by default) or the Studio trigger. Email content never enters events — `llm.call` cache info is sanitized to safe scalar fields (prompt-bearing `intent`/`query`/`raw` are dropped). Retention is strictly opt-in (`--events-retention-days=<n>` or `StudioServerOptions.eventRetentionDays`); nothing is deleted by default. Orphaned runs (crashed processes leave `triage_runs` rows stuck in `running`) are surfaced read-only at `GET /api/triage/orphans` and only reaped explicitly via `POST /api/triage/orphans/reap`.

---

## 2. Deferred Capabilities

- **Streaming Completions:** Real-time token streaming in the agent loop is deferred until Echo Gate streaming contracts are finalized.
- **Mutating Tools & Approval Gates (M5):** Write actions (`create_api_key`, `revoke_api_key`, cache evictions) require an explicit approval mechanism before inclusion.
- **NestJS Server Surface (ADR 0004):** The harness core remains plain TypeScript; NestJS is deferred for a potential future server-side control plane.
- **Fixture Trajectory Assertions (M4):** Automated evaluation harnesses using pre-recorded fixtures are planned for M4.

---

## 3. Known Gaps & Discrepancies

- **Trace Correlation Plumbing:** Echo Gate echoes and logs `X-Request-ID` but does not persist it on `/gateway-requests` rows. Durable run↔trace correlation must route through `cache_info.exact_hash` → `GET /gateway-requests/by-hash/{hash}`.
- **Identity Override in Request Bodies:** In Echo Gate, `tenant_id` and `user_id` passed in request bodies override API key credentials. `LlmClient` deliberately never transmits them in request bodies.
- **Reasoning Token Consumption:** Models emitting `reasoning_content` (such as `gpt-oss-20b`) consume `max_tokens` from generation budgets, which can result in empty completion strings with `finish_reason: "length"`.
- **Cache Bypass on Tool Turns:** Tool turn follow-up completions intentionally bypass semantic caching in the gateway (`source: "llm"`).
