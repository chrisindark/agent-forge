# Architecture

Describes the system as it exists today (M0–M6), consolidated from the
original `SPEC.md` and `PLANS.md` (2026-10-20; see
[Document provenance](#document-provenance)). For scope/sequencing see
[ROADMAP.md](./ROADMAP.md). For visual diagrams, flowcharts, and a non-technical mental model, see the [Visual Architecture Guide](./docs/visual-architecture-guide.md).

## Layer model

```
┌──────────────────────────────────────────────────────────────┐
│  AgentRunner (planned entry point; today the agent factories) │
├──────────────┬──────────────────────────┬────────────────────┤
│ Agent        │ AgentRuntime             │ AgentHarness       │
│ (Create)     │ (Execute)                │ (Control)          │
│              │                          │                    │
│ identity,    │ reasoning/action loop,   │ budgets, events,   │
│ prompt, tool │ LLM requests, tool exec, │ tracing, retries,  │
│ decls, perms │ ctx assembly, stops      │ evals, reproduc.   │
├──────────────┴──────────────────────────┴────────────────────┤
│              Gateway adapter (configured gateway specifics)    │
└──────────────────────────────────────────────────────────────┘
```

Mapping to code:

- *Create* → agent definitions (`src/agents/gmail-assistant/`) + `ToolRegistry`
- *Execute* → `agent-loop.ts` + `llm-client.ts`
- *Control* → budgets/stop conditions, approval gates, and mutation budgets in
  `agent-loop.ts`/`ToolExecutor`; event emission via `AgentEvent`; run records
  and cost via `RunTracer`; timeouts in `ToolExecutor`/clients; evals under
  `src/evals/`.

## Module map (as implemented)

```
src/
  index.ts                  public surface — everything else is re-exported here
  core/                     provider-agnostic runtime; ZERO gateway knowledge
    types.ts                Message, ToolCall, ToolDef, ToolContext, AgentResult, RunEvent
    config.ts               zod-validated env config (CONFIGURATION.md)
    errors.ts               GatewayError + status classification + Retry-After parsing
    agent-loop.ts           runAgent() — the SPEC §7 loop
    llm-client.ts           LlmClient — OpenAI-compatible chat, no streaming
    tools/
      registry.ts           ToolRegistry — accumulate ToolDefs, emit OpenAI tools[]
      executor.ts           ToolExecutor — validate args (zod), timeout, structured outcomes
    gateway/
      gateway-client.ts     GatewayClient — typed HTTP transport (auth header, timeouts, health)
  agents/gmail-assistant/
    prompt.ts               GMAIL_ASSISTANT_SYSTEM_PROMPT (triage rules, untrusted-inbox rules)
    tools.ts                createGmailAssistantTools() — binds the Gmail tool catalog
    agent.ts                createGmailAssistantAgent() — config → clients → registry → runAgent
  tools/gateway/
    index.ts                createGatewayDiagnosticTools() — the nine read-only tools
    health.ts               gateway_health tool
    traces.ts               list_traces / get_trace / get_trace_by_hash
    analytics.ts            cache_dashboard / latency_report / list_usage
    retrieval.ts            recall_diagnostics / rerank_check
```

Dependency direction (enforced by convention and the layer comment in
`types.ts`): `core/` must never import from `agents/` or `tools/gateway/`, and
core types must never gain gateway-shaped fields. Gateway-specific inputs
(`service_name`, `session_id`) enter as `extraBody`/options in the wiring layer
(`agents/gmail-assistant/agent.ts`), keeping the runtime target-agnostic.

## Locked decisions

Constants the rest of this document assumes (originally SPEC §4):

| Decision               | Choice                                       |
| ---------------------- | -------------------------------------------- |
| Harness language/stack | **TypeScript / Node** (≥ 20, strict ESM)     |
| First agent scope      | **Read-only v1**                             |
| Tool execution         | **In-process functions** (JSON-schema specs) |
| First target model     | **`openai/gpt-oss-20b` via Groq**            |
| Gateway base URL       | `http://localhost:8000` (configurable)       |
| Core framework         | Plain TypeScript; NestJS reserved for a later control plane ([ADR 0004](./docs/adr/0004-plain-ts-core-nestjs-deferred.md)) |

## First target: Echo Gate

The current reference gateway is an OpenAI-compatible LLM gateway with
multi-provider routing, Redis + Qdrant caching, Postgres tracing/usage (RLS per
tenant), Celery background jobs, and a usage/quota layer. The harness targets
**a configured gateway**, and the adapter layer below isolates whatever gateway
is in use; Echo Gate is the current first target.

**Capabilities the harness relies on from the current reference gateway**
(originally SPEC §2.1):

- `POST /api/v1/chat/completions` with native function calling: `tools`,
  `tool_calls`, `tool_choice` (`auto`/`required`/`none`/specific function),
  `finish_reason: "tool_calls"`.
- `response_format` (`json_object` / `json_schema`) for structured output.
- Multi-provider routing with automatic fallback provider and retries.
- Auth + isolation: `X-API-Key` resolves to a tenant/user; RLS applies; RPM/TPM
  quota → `429`; prepaid budget exhausted → `402`.
- Observability read APIs: `/gateway-requests` (list / get / by-hash),
  `/analytics/dashboard`, `/analytics/latency`; usage/cost endpoints.
- Diagnostics endpoints (exact/semantic search, Qdrant search).
- Cache introspection on every completion (`cache_info`) + the `X-Cache`
  header.

**Constraints that shaped the design** (originally SPEC §2.2), each with its
consequence:

| Constraint | Consequence in this codebase |
| --- | --- |
| **No streaming** (`stream` accepted but ignored) | `LlmClient` never streams; 120 s default timeout because tool turns chain provider calls |
| **No circuit breaker** (retries + single fallback only) | Harness backs off conservatively, never double-retries aggressively; breaker is an open question ([ROADMAP](./ROADMAP.md)) |
| **`tools` bypasses the semantic cache** | Tool turns are effectively uncached, `source: "llm"` ([docs/caching.md](./docs/caching.md)) |
| **Model allowlist per provider; fallback may switch the model** | Harness always reads the *effective* `model` back (`ChatResponse.model`) |
| **Default quota 10 RPM / 20 000 TPM** | A quota rule must be provisioned before multi-step runs ([docs/rate-limiting.md](./docs/rate-limiting.md)) |
| **RLS scopes trace reads to the caller's tenant** | Cross-tenant ops need the gateway's trusted-header mechanism (open question) |

## Agents

### Gmail Assistant (the shipped agent)

`createGmailAssistantAgent` (`src/agents/gmail-assistant/`) is the reference
agent: inbox triage with a deterministic safety policy, label management,
rollback, tenant-isolated SQLite tracking, and a continuous daemon. Its
mutating tools (`create_label`, `apply_label`, `mark_email_read`,
`mark_email_unread`) declare `mutating: true` and run behind
`ToolApprovalHandler` plus a per-run mutation budget in
`ToolExecutor`/`runAgent`.

### Gateway diagnostics (tools without a persona)

The nine read-only gateway tools — health triage, trace forensics, cache
performance, cost & usage, retrieval diagnostics — ship as
`createGatewayDiagnosticTools` (`src/tools/gateway/index.ts`). They answer
"why was this request slow?", "what's my cache hit rate this week?", "are
there false-positive cache hits?" — *by calling the gateway's own HTTP API*.
Bind them to a registry and drive them with `runAgent` from an agent
definition you write: a prompt + this tool list is all an agent needs.

**Why a read-only toolset first** (originally SPEC §3.3): zero external
integrations (its tools are contract-tested HTTP), it exercises the harness's
hard parts (native tool calling, multi-step loops, arg parsing, error
handling), answers are numeric and checkable (evaluable), it is read-only and
runs unattended, and it dogfoods the gateway's own observability.

**Deliberately not first** (§3.4): a coding/research assistant has no tools
(and thus doesn't test the harness); a full dev agent needs repo/sandbox
tooling far too broad for the first milestone.

## Boundaries and data flow

```
runAgent()
  → LlmClient.chat()  ──HTTP──▶ configured gateway ──▶ provider (e.g. Groq)
  ◀── ChatResponse { message, tool_calls?, usage, model, cacheInfo, xCache, requestId }
  → ToolExecutor.run(toolCall, { runId, signal })
  ◀── ToolOutcome { ok, result | error, durationMs }     (never throws — ADR 0003)
  → tool message pushed back into transcript → repeat or finish
```

### The agent loop contract (SPEC §7)

- Assistant messages are pushed back **preserving `tool_calls`**; tool messages
  **must carry `tool_call_id`** — both required by the gateway schema.
- Stop conditions, first match wins:
  1. model returns no `tool_calls` → success with `content`
  2. abort signal fires (between steps, before LLM call, or during tool exec)
  3. cumulative `usage.total_tokens` exceeds `budgetTokens`
  4. `maxSteps` exhausted → failed result
  5. a thrown error (e.g. fatal `GatewayError`) → failed result with its message
- Tool failures never abort the run; they are fed back as
  `{ok:false,error}` content (ADR 0003) so the model can self-correct.

## Identifier model (ADR 0002)

| Identifier | Scope | Who mints | Where it appears |
| --- | --- | --- | --- |
| `runId` | one agent run | harness (`run-<epoch>` default) | `RunEvent.run_started/run_finished`, `ToolContext.runId` |
| `requestId` | one LLM HTTP call | harness (`af-<uuid>`) | sent as `X-Request-ID`, `RunEvent.llm_call.requestId`, gateway app logs (`[req_id=…]`) |
| `exact_hash` | one prompt → one trace row | gateway (`cache_info.exact_hash`) | durable run↔trace join (`GET /gateway-requests/by-hash/{hash}`) |
| correlation ID | gateway-internal fan-out | gateway servers | gateway internal logs only; **not exposed on responses**, deliberately unused here |

The request ID is *seeded, then verified*: the LB or gateway may override it, so
anything that depends on it must confirm the echo rather than assume it. Durable
correlation uses `exact_hash` (M1 finding — see the "Documented findings"
section of the [CHANGELOG 0.1.0](./CHANGELOG.md) entry and
[ADR 0002](./docs/adr/0002-run-id-request-id-correlation.md)).

## Error taxonomy (SPEC §11)

| `GatewayError.kind` — `auth` (401/403), `budget` (402), `validation`
(400/422), `quota` (429), `unavailable` (503), `transient` (5xx/timeout),
`network` (connection failure, status 0), `unknown`. `err.fatal` is true for
`auth`/`budget`/`validation` → fail fast, no retry. `quota` honors
`Retry-After`; the harness backs off conservatively because the current reference
gateway already retries and falls back internally. Full behavior table:
[docs/troubleshooting.md](./docs/troubleshooting.md).

Tool-level errors are orthogonal: `ToolExecutor` returns codes
`unknown_tool | invalid_json | invalid_arguments | timeout | aborted |
tool_error` as structured outcomes instead of throwing.

## Testing architecture

All tests are hermetic: `fetch` and the LLM are injected fakes
(`fetchImpl`, `LlmLike`); nothing in `tests/` performs network I/O. The live
path is exercised separately via `npm run smoke` against a real gateway. See
[DEVELOPMENT.md](./DEVELOPMENT.md) for how this is enforced.

## Decisions

Recorded in [docs/adr/](./docs/adr/):

- [ADR 0001 — ESM + NodeNext and `.js` relative imports](./docs/adr/0001-esm-nodenext-js-extensions.md)
- [ADR 0002 — Run ID vs request ID vs gateway correlation ID](./docs/adr/0002-run-id-request-id-correlation.md)
- [ADR 0003 — Tool executor never throws](./docs/adr/0003-tools-never-throw.md)
- [ADR 0004 — Plain TypeScript core; NestJS reserved](./docs/adr/0004-plain-ts-core-nestjs-deferred.md)

## Document provenance

`SPEC.md` and `PLANS.md` were consolidated into this docs set on 2026-10-20
(the pre-consolidation narrative is preserved in git history, before the docs
restructure commit). `src/` JSDoc headers and some doc prose still cite
`SPEC §N` / `PLANS §N` as historical provenance — this is where each of those
sections now lives:

| SPEC § | Now lives in |
| --- | --- |
| §1 Purpose & principles | [README](./README.md) (principles) |
| §2 Current gateway capabilities & constraints | This file — *First target: Echo Gate* + topical docs |
| §3 Agent design rationale | This file — *Agents* |
| §4 Locked decisions | This file — *Locked decisions* |
| §5 Architecture | This file (layer model, module map) |
| §6 LLM client contract | [API_REFERENCE](./API_REFERENCE.md) (LLM client) |
| §7 Agent loop | [docs/concepts](./docs/concepts.md) + this file (loop contract) |
| §8 Tool interface | [API_REFERENCE](./API_REFERENCE.md) (tool system) |
| §9 Tool catalog | [ROADMAP](./ROADMAP.md) (M2 scope) |
| §10 Configuration | [CONFIGURATION](./CONFIGURATION.md) |
| §11 Errors & resilience | [docs/troubleshooting](./docs/troubleshooting.md) + this file |
| §12 Observability & tracing | [docs/analytics](./docs/analytics.md) |
| §13 Evaluation | [ROADMAP](./ROADMAP.md) (M4) |
| §14 Prerequisites & gotchas | [docs/deployment](./docs/deployment.md), [docs/getting-started](./docs/getting-started.md), [SECURITY](./SECURITY.md) |
| §15 Milestones | [ROADMAP](./ROADMAP.md) |
| §16 Open questions | [ROADMAP](./ROADMAP.md) |

| PLANS § | Now lives in |
| --- | --- |
| §1 Product shape | [README](./README.md) (layer table) + this file (layer model) |
| §2 Components & invariants | This file (module map, loop contract) |
| §6 / §10 / §11 Milestone logs | [ROADMAP](./ROADMAP.md) status + [CHANGELOG](./CHANGELOG.md) 0.1.0 |
| §9 Framework decision | [ADR 0004](./docs/adr/0004-plain-ts-core-nestjs-deferred.md) |
| Everything else | Mapped identically to the SPEC rows above |
