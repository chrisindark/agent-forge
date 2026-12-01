# Roadmap

Consolidates the original `SPEC.md` §15 and `PLANS.md` §6/§9–§11 (folded into
this docs set on 2026-10-20 — history preserved in git before the docs
restructure). This file summarizes status and scope; the granular progress log
for shipped milestones lives in [CHANGELOG.md](./CHANGELOG.md).

## Milestones

| Milestone | Scope | Status |
| --- | --- | --- |
| **M0** — scaffold | TS config, env loading (zod), `ToolRegistry`/`ToolExecutor`, `GatewayClient`, `gateway_health` tool, hermetic smoke tests | ✅ Complete (2026-10-18) |
| **M1** — LLM client + loop | `LlmClient` (per-call `X-Request-ID`, effective-model read-back, `cache_info`/`X-Cache` capture, no streaming), `runAgent` loop, Echo Ops agent definition, live round-trip verification via Groq | ✅ Complete (2026-10-18) |
| **Gmail Assistant** (Phases 1–7) | Factory skeleton, OAuth2 client, classification schema (Ollama/Qwen), Gmail tools (`list_emails`, `get_email`, `list_labels`, `create_label`, `apply_label`), batch triage workflow, Phase 6 inbox safety policy, Phase 7 SQLite deduplication (`< 0.1ms`), tenant isolation, checkpoint resumption, and CLI runner (`scripts/cleanup-inbox.ts`) | ✅ Complete (2026-11-11) |
| **M2** — full toolset | Registry + executor at scale; complete read-only Echo Ops diagnostic catalog (table below) | ✅ Complete — 9 of 9 tools shipped (2026-11-28) |
| **M3** — run tracing + storage | RunTracer (capture `cache_info`/usage/cost), JSONL run records, `X-Request-ID` correlation plumbing, CLI inspection tool (`scripts/inspect-runs.ts`), tenant-isolated SQLite store | ✅ Complete (2026-11-11) |
| **M4** — evals + CI | Trajectory assertions, recorded fixtures in CI, separate live-smoke job | ✅ Complete (2026-11-11) |
| **M5** — hardening | Budget/max-step guards, 429/402 handling, prompt-injection review, mutation budget + approval gate (v2 tools) | 🟨 Partial — guards, 429 backoff, approval gates, mutation budget, and the prompt-injection red-team suite shipped; gateway v2 mutating tools deferred |
| **M6** — control plane + web studio | Embedded Studio Server (`src/server/studio-server.ts`, `npm run studio`), visual dashboard, interactive triage runner, scheduler, approval console, trace observability | ✅ Shipped (2026-11-28) |

Current verification baseline: `npm run typecheck && npm test && npm run build &&
npm run docs:check` clean — **307 tests passing across 23 hermetic files**,
`dist/` emitted as ESM + declarations, and 14 documented capabilities verified
against real tests and exports by the doc-drift guard.

## M2 tool catalog (originally SPEC §9)

| Tool                        | Gateway call                                  | Key args                                                                                      |
| --------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `gateway_health`            | `GET /api/v1/health/{ready,worker,celery}`    | — (✅ already shipped, M0)                                                                    |
| `list_traces`               | `GET /api/v1/gateway-requests/`               | `routing_decision`, `min_latency_ms`, `has_error`, `evaluation_status`, `time_range`, `limit` |
| `get_trace`                 | `GET /api/v1/gateway-requests/{id}`           | `log_id`                                                                                      |
| `get_trace_by_hash`         | `GET /api/v1/gateway-requests/by-hash/{hash}` | `exact_hash`                                                                                  |
| `cache_dashboard`           | `GET /api/v1/analytics/dashboard`             | `time_range`                                                                                  |
| `latency_report`            | `GET /api/v1/analytics/latency`               | `time_range`                                                                                  |
| `list_usage`                | `GET /api/v1/llm-usage/`                      | `start_time`, `end_time`, `limit`                                                             |
| `recall_diagnostics`        | `POST /api/v1/chat/completions/exact-search`  | `model`, `messages`                                                                           |
| `rerank_check` _(optional)_ | `POST /api/v1/verifier/predict/rerank`        | `query`, `candidates`                                                                         |

All nine are shipped: `gateway_health`, `list_traces`, `get_trace`,
`get_trace_by_hash`, `cache_dashboard`, `latency_report`, `list_usage`,
`recall_diagnostics`, and the once-optional `rerank_check`. Every tool is
read-only and reaches the gateway only through `GatewayClient`. Binding lives in
`src/agents/echo-ops/tools.ts`.

## M4 evaluation approach (originally SPEC §13)

- **Trajectory assertions first:** given a fixed prompt, assert the expected
  tool sequence and key argument values, plus numeric answers within tolerance.
- **No exact-text assertions** — Groq is non-deterministic.
- **CI uses recorded fixtures; a separate job runs a live smoke test** against
  the gateway. Keeps CI hermetic while still catching integration drift.

## M6 unified control plane & web studio (ADR 0004)

- **Unified agent dashboard:** Visual management interface to discover, initialize, and trigger registered agents (Echo Ops, Gmail Assistant, future agents).
- **Observability & trace viewer:** Interactive timeline of agent reasoning steps, tool invocations, token accounting, per-call latency, and gateway cache efficiency.
- **Scheduling & background runners:** Scheduled cron/interval triggers for automated processing runs (e.g. periodic Gmail batch processing).
- **Human-in-the-loop approval console:** Review and approve proposed mutating actions (labels, archive candidates, API key changes) before execution.
- **Tenant management & isolation:** Multi-account segregation with dedicated audit stores and isolated credentials.

## v2 mutating toolset (gated)

The Gmail assistant already ships the first mutating tools (`create_label`,
`apply_label`, `mark_email_read`, `mark_email_unread`). Each declares
`mutating: true` and is gated by `ToolApprovalHandler` plus a per-run mutation
budget in `ToolExecutor`/`runAgent`. The gateway v2 catalog (`create_api_key`,
`revoke_api_key`, `queue_evaluation`, `calculate_costs`) is still unshipped and
must adopt the same gate. The integration design — gate order, the gateway
contract that must be confirmed before coding, rollout slices, and acceptance
criteria — is in [`docs/m5-mutating-tools.md`](./docs/m5-mutating-tools.md).

## Open questions (SPEC §16 / PLANS §8)

1. **Circuit breaker** — the gateway only retries + single fallback. Add one
   harness-side, gateway-side, or defer? (Not yet decided.)
2. **Evals split** — confirm fixtures-in-CI vs live-smoke separation.
3. **Cross-tenant ops** — is tenant-scoped (RLS) visibility enough, or does the
   ops agent eventually need trusted cross-tenant access?
4. **Streaming** — out of scope until the gateway implements it.
5. **MCP** — expose the toolset over MCP later; the `ToolDef` interface was
   designed to allow it.
6. **Multi-agent** — runtime is generic; a new agent should only need a system
   prompt + tool set (`agents/echo-ops/` is the template).
7. **Framework choice** — decided: plain TypeScript for the core, NestJS
   reserved for a later `server/` control plane wrapping `AgentRunner`
   ([ADR 0004](./docs/adr/0004-plain-ts-core-nestjs-deferred.md)).

## Pending upstream items (M1 findings)

- The gateway echoes and logs `X-Request-ID` but does **not** persist it on
  `/gateway-requests` rows; durable run↔trace correlation currently goes
  through `cache_info.exact_hash` → `GET /gateway-requests/by-hash/{hash}`.
  Worth raising upstream so `list_traces` can filter by request ID directly.
