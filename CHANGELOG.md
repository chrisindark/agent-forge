# Changelog

All notable changes to agent-forge are documented here. Format based on
[Keep a Changelog](https://keepachangelog.com/); versioning per
[RELEASES.md](./RELEASES.md) (SemVer; pre-1.0 minors may break).

## [Unreleased]

Milestone work landed since 0.1.0 but not yet cut as a release: M2, M3, M4, M6,
and partial M5. See [ROADMAP.md](./ROADMAP.md) for what remains.

### Added

- **M2** — the full nine-tool read-only gateway diagnostics catalog:
  `list_traces`, `get_trace`, `get_trace_by_hash` (`src/tools/gateway/traces.ts`);
  `cache_dashboard`, `latency_report`, `list_usage`
  (`src/tools/gateway/analytics.ts`); `recall_diagnostics`, `rerank_check`
  (`src/tools/gateway/retrieval.ts`); and `gateway_health`. The two retrieval
  tools are POST + read-only, so `GatewayClient` gained a `post()` helper.
  Bindings live in `src/tools/gateway/index.ts` (`createGatewayDiagnosticTools`).
- **M3** — `RunTracer` JSONL run records with per-step latency, token usage,
  `cache_info`, and cost estimates (`src/core/tracing/`); `AgentEvent` stream
  with sanitized payloads; run↔trace correlation; `npm run inspect:runs`.
- **Gmail assistant** — OAuth2 account store, Gmail client and tools
  (`list_emails`, `get_email`, `list_labels`, `create_label`, `apply_label`,
  `mark_email_read`, `mark_email_unread`, `gmail_search_threads`), batch triage
  workflow with deterministic safety policy, label manager, rollback engine,
  tenant-isolated SQLite/memory stores, checkpointing, and the
  `npm run cleanup:inbox` runner.
- **M4** — classification evaluation suite over a ground-truth fixture set
  (`npm run eval`) and deterministic trajectory assertions over recorded
  fixtures (`npm run eval:trajectories`), plus the CI gates that run them.
- **M5 (partial)** — `ToolApprovalHandler` approval gate and per-run mutation
  budget for `mutating: true` tools, structured termination reasons, 429
  rate-limit backoff, and a prompt-injection red-team suite
  (`tests/injection.test.ts` + `tests/fixtures/injection-payloads.ts`) covering
  system-prompt construction, tool messages, argument smuggling, and
  injection-driven mutation attempts.
- **M6** — embedded Studio server and dashboard (`npm run studio`): triage
  runs, approval console, scheduler start/stop, event stream, run/trace
  inspection, and orphan detection/reaping. Optional shared-token
  authentication (`STUDIO_AUTH_TOKEN`): bearer header or `studio_token` cookie,
  constant-time comparison, `401` + `WWW-Authenticate` on failure, with only
  the static shell and OAuth callback unauthenticated. The approve console
  applies its Gmail mutation through the shared `apply_label` tool and
  `ToolExecutor` — one-mutation budget, `TOOL_TIMEOUT_MS`, structured error
  `code`s in the response, and a gate that re-reads the record so a concurrent
  second approval returns `409` instead of writing twice.
- **Operations & tooling** — continuous `DaemonRunner` with lockfile and
  exponential backoff (`npm run daemon`), gitleaks/coverage/doc-capability CI
  gates, `npm run docs:check`, and agent skills under `.agents/skills/`.
- **Daemon overlap guard** — `DaemonRunner` now keeps at most one triage
  iteration in flight: `runOnce()` against a `running`/`sleeping`/`stopping`
  daemon rejects with `DaemonBusyError`, a second `start()` joins the existing
  loop instead of resolving immediately, `start()` during shutdown is refused,
  and a manual run restores its pre-run state and releases the tenant lock.
  `stop()` now aborts **and awaits** an in-flight manual `runOnce()` as well as
  the polling loop before releasing the tenant lock, and `start()` is refused
  while a manual iteration owns the runner.
- **Cron scheduling in Studio** — `startScheduler({ schedule })` and
  `POST /api/scheduler/start` accept a five-field cron expression (local time;
  `*`, ranges, lists, steps, DOM/DOW OR semantics) instead of only a fixed
  interval. A zero-dependency parser (`parseCronExpression`, `CronSchedule`,
  `InvalidCronExpressionError`) rejects malformed or impossible expressions
  with `400` before touching the running scheduler, the timer re-arms for the
  next true occurrence (`nextRunAt` never drifts), and the dashboard gained a
  cron field and badge.
- **Cron occurrence preview** — `previewCronOccurrences(expression, count, from)`
  and `GET /api/scheduler/preview` return the next occurrences (ISO, local
  time) of a five-field cron expression without starting the scheduler, so
  schedules are verifiable before they run; the dashboard gained a **Preview**
  button that lists the next five runs. Invalid or impossible expressions and
  an out-of-range `count` (`1`–`50`) return `400`.
- **Studio shutdown drains in-flight runs** — `StudioServer.stop(timeoutMs = 10_000)`
  now waits (bounded) for scheduled and manual cleanup runs to settle before
  closing the SQLite store, so shutdown cannot fail a run's writes. Shutdown
  also refuses new work: `POST /api/cleanup/run` returns `503` and the
  scheduler stops instead of starting another run.
- **Terminal SQLite store close** — `SqliteTriageStore.close()` now marks the
  instance closed, so later calls throw instead of lazily reopening a fresh
  connection. Without this, a cleanup run that outlived Studio's drain timeout
  resumed against a newly opened database that shutdown never closed and
  reported success. The drain-timeout path now has direct test coverage.
- **Daemon shutdown keeps the tenant lock until work settles** — when an
  aborted iteration outlives `stop(timeoutMs)`, the runner now stays in
  `stopping` and retains `daemon.lock` (still refusing `start()`/`runOnce()`)
  until that iteration finishes, instead of releasing the lock while aborted
  work was still writing checkpoints. Duplicate `stop()` calls share one drain.
- **Daemon CLI flag parsing is unit-tested** — the `scripts/daemon.ts` argument
  parser moved to `src/agents/gmail-assistant/daemon-args.ts`
  (`parseDaemonArgs`) so the flag surface (defaults, clamping, `--events`
  validation, and the `--interval`/`--schedule` conflict) is covered hermetically.
- **Cron scheduling in the daemon** — `DaemonOptions.schedule` (and
  `npm run daemon -- --schedule="0 8 * * 1-5"`) runs the continuous runner on the
  same five-field cron expressions Studio accepts, in local time, instead of a
  fixed interval. The loop waits for the next true occurrence (no interval
  accumulation), `DaemonStatus.schedule` reports the expression in effect, and
  malformed or never-firing expressions fail fast in the constructor with
  `InvalidCronExpressionError`. Error backoff can delay an occurrence but never
  advances it, and waits beyond `setTimeout`'s ~24.8-day ceiling are chunked.
  `--interval` and `--schedule` are mutually exclusive. The parser moved to
  `src/core/cron.ts` (still exported from the package root) so the daemon does
  not depend on the server layer.
- **Daemon event sinks** — the previously parsed-but-inert `daemon --events=`
  flag now works: `DaemonOptions.eventSinks` receives each iteration's
  `AgentEvent` envelope stream, and the CLI builds them from `sqlite`
  (`run_events`, default), `stderr` (NDJSON), or `off`. Sink failures are
  isolated and never abort a run.
- **Lint & format** — flat ESLint config (`eslint.config.js`) over every
  TypeScript file with Prettier (`eslint-config-prettier`) driving style from
  `.prettierrc.json` / `.prettierignore`; `npm run lint`, `lint:fix`, `format`,
  and `format:check`, with `lint` + `format:check` enforced in the CI
  `checks` job.
- **Studio per-tenant run guard** — `POST /api/cleanup/run` and the Studio
  scheduler now share an in-flight guard per tenant: a concurrent manual run
  returns `409` instead of double-writing records and Gmail labels, and a
  scheduler tick that fires while the tenant is busy is skipped and recorded
  (`skippedRuns`, `lastSkippedAt`) rather than overlapping.
- **Tool timeout cancellation** — `ToolExecutor` now passes each handler a
  `ctx.signal` linked to the run's signal and aborts it when the per-tool
  deadline fires, so gateway/Gmail/fetch I/O actually stops on a `timeout`
  outcome instead of running on detached. A handler that settles after the
  deadline can no longer raise an unhandled rejection.
- **Packaging** — `package.json` now publishes deliberately: `files` allow-lists
  `dist/` and the top-level docs, an `exports` map (`.` plus `./package.json`)
  matches `main`/`types`, and `repository`/`homepage`/`bugs` point at the GitHub
  repo. `tests/package-metadata.test.ts` guards those invariants, including that
  any future `bin` entry resolves into `dist/` rather than TypeScript sources.

- **Repeatable live daemon smoke** — `scripts/stub-gateway.mjs` serves a
  loopback-only, OpenAI-compatible stub that returns one fixed classification per
  thread, and `DEVELOPMENT.md` now has recipes for a real-gateway cycle, a
  stub-model cycle against the real inbox, and cron firing with graceful
  `SIGTERM`.

### Removed

- **Echo Ops agent** — `createEchoOpsAgent`, `ECHO_OPS_SYSTEM_PROMPT`, and
  `src/agents/echo-ops/` are gone, along with the design-only M5 gateway
  mutating-tool contract (`docs/m5-mutating-tools.md`), the
  `npm run contract:gateway` capture script and its tests, and the Echo Ops
  round trip in the live smoke test. The nine read-only gateway tools remain as
  an agent-agnostic catalog (`createGatewayDiagnosticTools`), and the trajectory
  fixtures now target that `gateway` catalog.

### Fixed

- **`daemon --once` fails closed** — a single-cycle run that ends in a failed cycle
  now prints the structured error and exits `1` instead of exiting `0`, so cron and
  systemd can see the failure. Found in a live dry-run with the gateway down; the
  successful path still exits `0`.

### Changed

- Hermetic suite grew from 44 tests in 7 files to **302 tests in 22 files**.
- `npm run check` is now the documented aggregate gate
  (`typecheck && test && build && docs:check`).

## [0.1.0] — 2026-10-18

First milestone pair shipped: M0 scaffold + M1 LLM client/agent loop, verified
live end-to-end through a compatible gateway → Groq.

### Added

- **M0** project scaffold: `package.json` / `tsconfig.json` (strict,
  `noUncheckedIndexedAccess`, `noImplicitOverride`, `noFallthroughCasesInSwitch`)
  / `tsconfig.build.json` / `vitest.config.ts` / `.env.example` / `.gitignore`.
- **Configuration**: `loadConfig` / `AppConfig` / `ConfigError` — zod-validated
  env parsing that aggregates every invalid field at once; defaults per SPEC §10.
- **Core types**: `Message`, `ToolCall`, `ToolDef`, `ToolContext`, `OpenAIToolDef`,
  `TokenUsage`, `AgentResult`, `RunEvent` (+ `emptyUsage`/`addUsage`).
- **Tool system**: `ToolRegistry` (register/get, `toOpenAI()` OpenAI-compatible
  `tools[]` emitter) and `ToolExecutor` (zod arg validation, per-tool timeout,
  **never throws**, structured `ToolOutcome`s with codes `unknown_tool`,
  `invalid_json`, `invalid_arguments`, `timeout`, `aborted`, `tool_error`).
- **Gateway transport**: `GatewayClient` (`X-API-Key` injection, timeouts,
  `requestDetailed` header access, three-endpoint `health()` fan-out with
  degraded-subsystem aggregation) and the `gateway_health` tool.
- **Errors**: `GatewayError`, `GatewayErrorKind`, `classifyStatus`,
  `parseRetryAfterMs` (Retry-After seconds-or-HTTP-date), `fatal` semantics per
  SPEC §11.
- **M1 — LLM client**: `LlmClient` — OpenAI-compatible, no streaming; effective
  model read-back (gateway fallback may switch model); `cache_info` +
  `X-Cache` capture; per-call `X-Request-ID` minting (`af-<uuid>`);
  `ChatRequest`/`ChatResponse`/`LlmLike` (injectable for tests).
- **M1 — Agent loop**: `runAgent` implementing SPEC §7 — `tool_calls` preserved
  on assistant echo, `tool_call_id` on tool messages, stop conditions
  (final answer / abort / token budget / MAX_STEPS / thrown error), tool errors
  fed back as `{ok:false,error}` for model self-correction, `RunEvent` stream.
- **M1 — Echo Ops agent**: `agents/echo-ops` (read-only v1 system prompt, tool
  binding, runtime wiring; M1 toolset = `gateway_health` only; `service_name`
  and `session_id` injected as `extraBody`, keeping core gateway-free).
- **Infrastructure**: vitest harness (7 hermetic test files, 44 tests) with
  fully injected egress (`fetchImpl` / `LlmLike` fakes); `npm run smoke` live
  probe against a real gateway.
- **Live verification** (2026-10-18): round trip via a compatible gateway → Groq —
  LLM step 1 → `gateway_health` (~1 s, ok) → LLM step 2 → correct final answer
  naming the real Celery degradation; 2 steps, 905 tokens.
- **Environment provisioning** for M1 (a compatible gateway side): admin key
  (`agent-forge-m1`), tenant API key (`acme`/`ops-agent`), and quota rule 131 —
  60 RPM / 200 000 TPM for `acme` × `groq` × `openai/gpt-oss-20b`.

### Changed

- `ToolContext.requestId` renamed to `ToolContext.runId` (2026-10-19, pre-1.0
  break): tools receive the **run-scoped** identifier; per-request IDs live on
  `RunEvent.llm_call.requestId` and returned `ChatResponse.requestId`. Rationale
  in [docs/adr/0002-run-id-request-id-correlation.md](./docs/adr/0002-run-id-request-id-correlation.md).
- The gateway's server-side correlation ID is deliberately **not** consumed:
  it exists only inside gateway internal logs and is not exposed on responses
  (ADR 0002).

### Rejected / not implemented

- CommonJS build output (ESM-only by design, ADR 0001); streaming (gateway
  ignores `stream`); circuit breaker (open question, ROADMAP).

### Documented findings (M1)

- Gateway traces do **not** persist `X-Request-ID`; durable correlation uses
  `cache_info.exact_hash` → `GET /api/v1/gateway-requests/by-hash/{hash}`.
- Exact cache replay of an identical prompt in ~15–30 ms keyed on model + user
  text (independent of `max_tokens`); tool turns bypass semantic caching by
  design.
- `reasoning_content` from `openai/gpt-oss-20b` consumes `max_tokens` and is
  dropped from the transcript.
