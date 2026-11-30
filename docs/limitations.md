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

### Read-Only by Default, Mutations Behind a Gate
Echo Ops is strictly read-only. Write-capable tools exist only in the Gmail assistant (`create_label`, `apply_label`, `mark_email_read`, `mark_email_unread`); each declares `mutating: true` and `ToolExecutor`/`runAgent` route it through a `ToolApprovalHandler` plus a per-run mutation budget. Approval handlers fail open when none is configured, so integrators must supply one before enabling mutating tools in an unattended process.

### Prompt-Injection Defense Is Structural, Not Model-Level
`tests/injection.test.ts` replays a fixed adversarial corpus through the real loop, executor, prompt builders, and approval gate, asserting that untrusted text never reaches a system message, never adds transcript messages or tool calls, cannot smuggle gate fields through tool arguments, and cannot bypass the approval gate or mutation budget. It does not measure how a *live* model reacts to injected text: a model that obeys an injection can still emit a wrong classification or a harmful proposed action. The read path is read-only and the write path is approval-gated for exactly that reason.

### Event Persistence, Retention & Orphans
Every run's `AgentEvent` stream is persisted to the tenant DB (`run_events`) via the CLI (`--events=sqlite`, on by default for `cleanup:inbox` and `daemon`) or the Studio trigger. Email content never enters events — `llm.call` cache info is sanitized to safe scalar fields (prompt-bearing `intent`/`query`/`raw` are dropped). Retention is strictly opt-in (`--events-retention-days=<n>` or `StudioServerOptions.eventRetentionDays`); nothing is deleted by default. Orphaned runs (crashed processes leave `triage_runs` rows stuck in `running`) are surfaced read-only at `GET /api/triage/orphans` and only reaped explicitly via `POST /api/triage/orphans/reap`.

---

## 2. Deferred Capabilities

- **Streaming Completions:** Real-time token streaming in the agent loop is deferred until Echo Gate streaming contracts are finalized.
- **No Published CLI:** the tarball is library-only (`exports["."]` →
  `dist/index.js`). Operators (`studio`, `daemon`, `auth:gmail`,
  `cleanup:inbox`, …) live in `scripts/` and run through `tsx` from a checkout;
  publishing them as `bin` entries would require a compiled `scripts/` build.
- **Gateway v2 Mutating Tools:** `create_api_key`, `revoke_api_key`, `queue_evaluation`, and `calculate_costs` are unshipped; they must adopt the existing approval gate and mutation budget. The gated integration design, the gateway contract that must be settled first, and the per-tool acceptance criteria live in [`m5-mutating-tools.md`](./m5-mutating-tools.md).
- **NestJS Server Surface (ADR 0004):** The harness core remains plain TypeScript; NestJS is deferred for a potential future server-side control plane.

---

## 3. Known Gaps & Discrepancies

- **Trace Correlation Plumbing:** Echo Gate echoes and logs `X-Request-ID` but does not persist it on `/gateway-requests` rows. Durable run↔trace correlation must route through `cache_info.exact_hash` → `GET /gateway-requests/by-hash/{hash}`.
- **Identity Override in Request Bodies:** In Echo Gate, `tenant_id` and `user_id` passed in request bodies override API key credentials. `LlmClient` deliberately never transmits them in request bodies.
- **Reasoning Token Consumption:** Models emitting `reasoning_content` (such as `gpt-oss-20b`) consume `max_tokens` from generation budgets, which can result in empty completion strings with `finish_reason: "length"`.
- **Cache Bypass on Tool Turns:** Tool turn follow-up completions intentionally bypass semantic caching in the gateway (`source: "llm"`).
- **Studio Auth Is One Shared Token:** `StudioServer` is a local-only control plane. It rejects non-loopback `Host` headers (DNS rebinding), cross-origin `Origin`s (CSRF), cross-site `Sec-Fetch-Site` on mutating methods, and JSON bodies over `maxBodyBytes` (1 MiB default), and it emits no CORS headers. Optional authentication exists via `STUDIO_AUTH_TOKEN` (or `StudioServerOptions.authToken`): a single bearer token / `studio_token` cookie gates every route except the static dashboard shell and the OAuth callback. There is no per-user identity, role model, token rotation, or session expiry, and the token is compared as an opaque shared secret. When the variable is unset — the default — any local process that can reach the port can drive Studio, so bind it to loopback and front it with an authenticating reverse proxy before exposing it.
- **Gmail Credentials at Rest:** OAuth refresh tokens are stored in the account store as plaintext JSON on disk (`data/` is git-ignored), with no OS keychain integration or encryption at rest.
- **Approval Coverage Is Per-Route:** Studio's `POST /api/triage/approve` executes its Gmail write through the shared `ToolExecutor` (one-mutation budget, `TOOL_TIMEOUT_MS`, and a gate that re-reads the record so a concurrent second approval is rejected), but the gate is wired per route rather than enforced centrally, and no global `ToolApprovalHandler` exists. Agent runs still fail open when the caller supplies none.
- **Cron Schedules Are Local-Time, Five-Field Only:** Studio's `schedule` option and the daemon's `schedule` option / `--schedule` flag parse standard five-field cron (`minute hour day-of-month month day-of-week`) in the process's local timezone. There are no seconds, `@daily`-style macros, timezone selection, or named month/weekday tokens, and occurrences are found by walking the calendar at most five years ahead — an expression that cannot fire in that window is rejected as invalid. `GET /api/scheduler/preview` (and the dashboard's Preview button) shows the next occurrences without starting anything. DST gaps follow JavaScript `Date` semantics: a time that does not exist on the clock is shifted forward by `setHours`, so a `2:30` schedule fires at the shifted local time on that day. The daemon never queues missed occurrences: after a run it waits for the next match, and a long run simply pushes the next run past skipped occurrences. Its error backoff can delay an occurrence but never makes it fire earlier, and waits over ~24.8 days are chunked because a single `setTimeout` cannot hold them.
- **Daemon Shutdown Is Bounded but the Lock Outlives It:** `DaemonRunner.stop(timeoutMs = 10_000)` aborts the in-flight iteration and waits for it to checkpoint. If it is still running when the deadline passes, `stop()` resolves and the runner reports `stopping`, but it keeps the tenant `daemon.lock` (and keeps rejecting `start()`/`runOnce()`) until that iteration settles, so a replacement daemon cannot triage the same tenant while aborted work is still writing checkpoints. A second `stop()` joins the drain instead of racing it. The lock is released by that final teardown even though its owner already reported `stopped` to its caller.
- **Scheduler Overlap Is Skipped, Not Queued:** Studio keeps at most one cleanup run per tenant in flight — a manual `POST /api/cleanup/run` against a busy tenant returns `409`, and a scheduler tick that lands mid-run is skipped (`skippedRuns` / `lastSkippedAt`), so a slow run loses ticks rather than stacking. There is no queue or catch-up. `server.stop(timeoutMs = 10_000)` does drain in-flight runs before closing the store, but the wait is bounded: a run that outlives the timeout is abandoned and the store closes underneath it. `SqliteTriageStore.close()` is terminal, so the abandoned run's next store call throws (recorded in `lastError`) instead of reopening a fresh handle that shutdown would never close; long-running work should be sized to finish inside that window (or `stop()` called with a larger timeout).
- **Tool Timeout Cancels Cooperatively:** `ToolExecutor` gives each handler a `ctx.signal` linked to the run's signal, and aborts it when the per-tool deadline fires, so I/O that forwards the signal (`GatewayClient`, `GmailClient`, `fetch`) is cancelled with the `timeout` outcome. A handler that ignores `ctx.signal` keeps running until its own I/O settles; the executor cannot interrupt CPU-bound or un-signalled work.
