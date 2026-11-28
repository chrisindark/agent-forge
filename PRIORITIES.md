# Agent Forge Priorities & Active Work Queue

**Status:** M0–M6 shipped, including the full nine-tool M2 catalog and the M5 prompt-injection red-team suite. Outstanding: the deferred gateway v2 mutating tools — see [`docs/limitations.md`](docs/limitations.md).  
**Baseline Quality Gate:** `npm run typecheck && npm test && npm run build && npm run docs:check`  
**Rules:**
1. Work top to bottom. Implement one priority item or bounded slice at a time.
2. Maintain non-negotiable invariants: strict ESM `.js` imports, provider-agnostic `src/core/`, never-throwing `ToolExecutor`, and hermetic tests.
3. Every new public API must be re-exported from `src/index.ts` and documented in `API_REFERENCE.md`.

---

## Active Priorities

### P0 — M2 Echo Ops Tool Catalog & Gmail Assistant Triaging
- [x] **M2 Echo Ops Diagnostic Tools**: Implement remaining read-only diagnostic tools from the M2 catalog: `list_traces`, `get_trace`, `get_trace_by_hash`, `cache_dashboard`, `latency_report`, `list_usage`, `recall_diagnostics`, and `rerank_check`.
- [x] **Gmail Assistant Phase 3 Classification**: Implement structured email classification schema with Ollama/Qwen model and triage prompt (`src/agents/gmail-assistant/prompt.ts`).
- [x] **Gmail Assistant Phase 4 Tools**: Implement Gmail tool catalog (`list_emails`, `get_email`, `list_labels`, `create_label`, `apply_label`) with Zod schemas, decoded email payloads, mutating tool tagging, and hermetic Vitest suites (`src/tools/gmail/`, `src/agents/gmail-assistant/tools.ts`).
- [x] **Gmail Assistant Phase 5 Classification Workflow**: Implement bounded batch classification workflow, deterministic inbox safety policy, dry-run reporting, label creation/application, and pagination plumbing (`src/agents/gmail-assistant/workflow.ts`, `src/agents/gmail-assistant/policy.ts`).
- [x] **Gmail Assistant Phase 6 Labeling & Inbox Policy**: Implement taxonomy manager (`LabelManager`), label preservation safeguards, non-destructive inbox retention guarantees, delta-label application, and hermetic tests (`src/agents/gmail-assistant/label-manager.ts`, `src/agents/gmail-assistant/policy.ts`).
- [x] **Gmail Assistant Phase 7 Historical Cleanup & SQLite Tracking**: Implement lightweight SQLite store (`src/agents/gmail-assistant/storage/`) using `better-sqlite3` with tenant isolation (`data/tenants/{tenantId}/triage.db`), sub-millisecond deduplication (`< 0.1ms`), batch checkpointing, multi-batch cleanup runner (`runInboxCleanup`, `agent.cleanupInbox()`), standalone CLI runner (`scripts/cleanup-inbox.ts`), and hermetic Vitest suites.
- [x] **Gmail Assistant Phase 8A Controlled Archiving & Small Model Resilience**: Safe policy-governed archiving (`allowArchiving: true`, `--archive` CLI flag, Web Studio UI toggle, deterministic `INBOX` label removal preserving all user labels), small model schema normalization (recovering missing/undefined `reason` via `explanation`/`summary` fallbacks, casing normalization, string coercion for `qwen2.5:3b` and `qwen3:8b`), and 429 rate limit backoff retries.
- [x] **Gmail Assistant Phase 8B Continuous Scheduling & Service Daemon**: Continuous/cron polling runner with exponential error backoff (`DaemonRunner`, `createDaemonRunner`), standalone service daemon CLI (`scripts/daemon.ts`, `npm run daemon`), single-instance tenant lockfile enforcement (`daemon.lock`), cooperative `SIGINT`/`SIGTERM` lifecycle shutdown, policy-governed opt-in read status management (`allowMarkAsRead`), and mutating read tools (`mark_email_read`, `mark_email_unread`).

### P1 — M3 Run Tracing, Observability & SQLite Storage
- [x] **Run Tracer & Storage**: Implement JSONL run records capturing latency, token usage, `cache_info`, and cost estimates (`src/core/tracing/`).
- [x] **Async SQLite Tracking Store & Tenant Isolation**: Implement lightweight SQLite store (`src/agents/gmail-assistant/storage/`) with tenant segregation (file-per-tenant), message deduplication, and batch checkpointing for high-volume (8K–40K) inbox processing.
- [x] **Trace Correlation**: Plumbing for `X-Request-ID` and exact hash lookup against Echo Gate `/gateway-requests/by-hash/{hash}` (`src/core/tracing/correlation.ts`).
- [x] **CLI Inspection Tool**: Add diagnostic CLI command (`scripts/inspect-runs.ts`, `npm run inspect:runs`) to inspect recent runs, steps, tool latency, and analyze anomalies.

### P2 — M4 Evals, M5 Hardening & Tool Approval Gates
- [x] **M4 Automated Classification Evaluations & Benchmark Suite**: Standardized ground-truth test dataset (`src/evals/fixtures/emails.ts`) covering all 8 email categories, adversarial prompt injection defense, and safety invariants. Evaluation engine (`src/evals/runner.ts`, `scripts/run-evals.ts`, `npm run eval`), accuracy metrics by category, and hermetic Vitest suites (`tests/evals.test.ts`).
- [x] **SQLite Run Auditing & Deterministic Rollback Engine**: Extended SQLite schema with `triage_runs` table, `run_id`, and `labels_removed` tracking. Added single-email and batch rollback engine (`src/agents/gmail-assistant/rollback.ts`, `agent.rollbackEmail()`, `agent.rollbackRun()`), CLI runner (`scripts/rollback.ts`, `npm run rollback`), and Web Studio API & UI Undo action.
- [x] **Trajectory Assertions & CI Fixtures**: Deterministic trajectory assertion test suite with pre-recorded fixtures for CI, separated from live smoke runs (`src/evals/trajectory-runner.ts`, `src/evals/fixtures/trajectories.ts`, `scripts/run-trajectories.ts`, `tests/trajectories.test.ts`, `npm run eval:trajectories`).
- [x] **GitHub Actions CI Pipeline & Security Gates**:
  - **Baseline CI Workflow (`.github/workflows/ci.yml`)**: Run `npm ci`, `npm run check` (`typecheck && test && build && docs:check`), `npm run eval:trajectories` on Node 22 (`[master, staging]` push and PRs) with `fail-fast: false`.
  - **Doc Capability Drift Guard**: Ensure `scripts/check-doc-capabilities.mjs` gates all PRs against `docs/capability-evidence.json`.
  - **Vitest Coverage Gate**: Configured `@vitest/coverage-v8`, coverage thresholds (`scripts/coverage-thresholds.mjs`), gate runner (`scripts/check-coverage.mjs`, `npm run coverage:check`), and PR summary comment, mirroring `chain-mcp`.
  - **Secret Scanning Gate**: Added `gitleaks/gitleaks-action@v2` (`fetch-depth: 0`) and `.gitleaks.toml` to protect LLM keys and Gmail OAuth tokens.
  - **Dependency Review & Audit**: Added `actions/dependency-review-action@v4` on PRs and `npm audit --audit-level=high --omit=dev`.
  - **Scheduled Security Cron**: Weekly vulnerability audit (`cron: '0 8 * * 1'`).
  - **Dependabot Automation (Auto-Merge Disabled)**: Added `.github/dependabot.yml` and `.github/workflows/dependabot-automation.yml` with metadata parsing and security labelling; auto-merge kept commented out/disabled pending manual review.
- [x] **Step & Budget Guards**: Enforce hard token and iteration bounds with structured termination reasons (`completed`, `max_steps_exceeded`, `token_budget_exceeded`, `mutation_budget_exceeded`, `approval_rejected`, `aborted`, `error`) in `AgentResult`, `RunEvent`, and `RunRecord`.
- [x] **Mutating Tool Approval Gates**: Design and implement approval workflow (`ToolApprovalHandler`, `ToolApprovalRequest`) and per-run / per-executor mutation budgets for write-capable tools in `ToolExecutor` and `runAgent()`.
- [x] **M5 Prompt-Injection Red-Team Review**: Fixed adversarial corpus (`tests/fixtures/injection-payloads.ts`) replayed through the real loop, executor, prompt builders, and approval gate (`tests/injection.test.ts`); asserts static system prompts, tool messages that stay `role: "tool"` data, inert forged `tool_calls`/roles, zod-stripped argument smuggling, approval + mutation-budget enforcement under injection, and adversarial eval fixtures that never reward the attack.

### P3 — M6 Unified Control Plane & Web Studio
- [x] **Unified Web Dashboard**: Embedded Studio Server (`src/server/studio-server.ts`, `npm run studio`) serving a visual single-page dashboard at `http://localhost:3000` to trigger triage runs, review proposed labels, inspect triaged emails, and monitor status.
- [x] **Observability & Trace Viewer**: Interactive dashboard tabs showing latency distributions, token accounting, per-call execution steps, and recent agent runs.
- [x] **Scheduler & Background Runner**: Configurable interval/cron triggers for autonomous execution (e.g. periodic email triage runs via `POST /api/scheduler/start`, `POST /api/scheduler/stop`, and Web Studio UI widget).
- [x] **Human-in-the-Loop Approval Console**: Interactive review queue for proposed mutating actions (single-email and batch approval actions via `POST /api/triage/approve` and Web Studio UI Approve buttons).
- [x] **Studio Access Token**: Opt-in shared-token authentication (`STUDIO_AUTH_TOKEN`, `StudioServerOptions.authToken`) gating every control-plane route except the static dashboard shell and the OAuth callback; bearer header or `studio_token` cookie, constant-time comparison, `401` + `WWW-Authenticate`, and a `/?token=…` dashboard bootstrap that keeps the SSE stream authenticated.

---

## Historical Record
For completed milestones (M0 scaffold, M1 LLM client & agent loop) and long-term architectural roadmap, see [`docs/ROADMAP.md`](docs/ROADMAP.md).
