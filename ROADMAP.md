# Agent Forge Roadmap

Single source of truth for shipped work, active priorities, and the path to a public Gmail assistant on Android/iOS/web. Work top to bottom; pick one bounded item at a time.

**Status legend:** ✅ done · 🟨 partial · ⬜ not started

**Verification baseline (current):** `npm run typecheck && npm test && npm run build && npm run docs:check && npm run lint && npm run format:check` — hermetic (no live LLM/Gmail smoke).

**Product direction (locked for planning):** v1 is a **server-backed, approval-gated Gmail triage assistant** (classify, label, review, approve, undo). No auto-send/forward/delete. The Android app is a **client/control plane**; triage runs on a hosted backend.

---

## 0. Shipped foundation (reference)

| Milestone | Status | Evidence / notes |
| --- | --- | --- |
| M0 — scaffold (config, ToolRegistry/Executor, LLM client base, hermetic tests) | ✅ | 2026-10-18 |
| M1 — LLM client + agent loop (request IDs, model read-back, cache info, no streaming) | ✅ | 2026-10-18 |
| M2 — (removed) gateway-specific diagnostics catalog | ✅ | removed in favor of provider-agnostic LLM integration |
| M3 — run tracing + storage (JSONL RunTracer, cost/correlation, `inspect:runs`, tenant SQLite) | ✅ | `src/core/tracing/*`, `scripts/inspect-runs.ts` |
| M4 — evals + CI (trajectory fixtures, eval runner, CI/coverage/secret/dependency gates) | ✅ | `.github/workflows/ci.yml`, `src/evals/*` |
| M5 — hardening (budgets, 429/402 handling, mutation budget + approval gate, prompt-injection red-team suite) | 🟨 | Guards/gates/red-team shipped; streaming, full circuit breaker, and fail-closed-by-default wiring remain (see Phase 1) |
| M6 — Studio control plane (dashboard, triage trigger, scheduler, approval console, trace/orphan views, shared-token auth) | ✅ | `src/server/studio-server.ts`, `npm run studio` |
| Gmail Assistant Phases 1–7 (OAuth, schema, 8 tools, batch triage, policy, label manager, SQLite dedup/checkpoint, cleanup runner) | ✅ | `src/agents/gmail-assistant/*`, `src/tools/gmail/*` |
| Gmail Assistant Phase 8A (controlled archiving + small-model resilience) | ✅ | opt-in `allowArchiving`, `INBOX` removal only via policy path |
| Gmail Assistant Phase 8B (daemon/scheduler, read-status opt-in, lockfile, SIGINT/SIGTERM) | ✅ | `src/agents/gmail-assistant/daemon*.ts`, `scripts/daemon.ts` |

### Current Gmail assistant capability (honest)

- ✅ Read/search/list/get mail, list/create/apply labels, mark read/unread tools (`src/agents/gmail-assistant/tools.ts`).
- ✅ Deterministic policy: dry-run default, low-confidence/action-required/urgent stay in INBOX, archive/read changes opt-in, rollback per message/run.
- ✅ Multi-account local store (one machine), SQLite per tenant, dedup/checkpoint/resume.
- ✅ Prompt-injection tests and structured tool outcomes (never-throw executor).
- ✅ L1 local fail-closed mutation path: executor denies mutating tools without approval handler; agent `run()` is read-only by default; non-dry-run workflow/cleanup mutations require explicit approval+budget and execute via `ToolExecutor`.
- ⬜ No send/reply/forward/delete/draft/trash/unsubscribe tools (intentional until gated + productized).
- ⬜ No public multi-user product surface.

---

## 1. Phase 0 — P0 security & product blockers (must close before any external user)

Goal: a stranger cannot access another account, no mutation happens without explicit approval, and credentials are protected.

- [x] **L1/P0.1 Fail-closed mutating execution (local)**
  - [x] `createGmailAssistantAgent` / runtime wiring supplies default deny-all `approvalHandler` and `mutationBudget=0`.
  - [x] Fresh `ToolExecutor` per run (no shared mutable mutation counter across runs/process lifetime).
  - [x] Agent `run()`/LLM-driven path cannot mutate Gmail by default (read-only registry); mutating tools require explicit opt-in + approval.
  - [x] Daemon/scheduler/Studio/CLI apply paths pass explicit operator approval+budget only for intentional non-dry-run actions; dry-run remains default.
  - [x] Tests: unapproved mutating tool call rejected; no handler configured => denied (fail-closed).

- [x] **P0.2 Server-side tenant binding & authorization**
  - [x] Derive tenant/account from authenticated session only; ignore client-supplied `tenantId`/`accountId` for authorization decisions.
  - [x] Per-user authorization check on every record/run/approve/rollback/scheduler endpoint.
  - [x] Studio shared-token mode clearly documented as local-admin only; public mode requires real identity.
  - [x] Tests: cross-tenant read/write/approve attempts denied.
  - Local enforcement: `StudioPrincipal`/`StudioAuthenticator` (`StudioServerOptions.authenticator`), per-route tenant authorization, admin-only global traces/scheduler. Supabase JWT verification + hosted tenant resolution wiring remains Phase 2.

- [x] **P0.3 Credential protection**
  - [x] Encrypt Gmail OAuth refresh/access tokens at rest (envelope encryption/KMS or OS secret store abstraction); no plaintext JSON in production mode.
  - [x] Token refresh/revocation/error handling; least-privilege scopes.
  - [x] Disconnect flow revokes/deletes tokens and purges tenant data (SQLite, run events, checkpoints, cached profile) with audit record.
  - [x] Secret redaction pass for logs/run records/events/errors.
  - Implementation: AES-256-GCM `enc:v1:` envelopes (`src/tools/gmail/token-cipher.ts`, injectable `TokenCipher`), `GMAIL_TOKEN_ENCRYPTION_KEY` required under `NODE_ENV=production`, local 0600 key file fallback, legacy plaintext auto-migration, atomic 0600 saves; rotated access/refresh tokens persisted from `GmailClient` refresh; `invalid_grant` is fatal; disconnect calls Google revocation (best-effort), deletes the encrypted record, drops the tenant DB (records/runs/events/checkpoints), and appends a redacted `data/audit.jsonl` entry; scopes reduced to `gmail.modify` only. Follow-ups: KMS/OS-keychain adapter + key rotation, env `.env` bootstrap token cleanup UX, global `data/runs.jsonl` tenant purge, full audit surface in P0.4, read-only `gmail.readonly` beta mode in P0.5.

- [x] **P0.4 Public-safety defaults**
  - [x] Rate limits per user/IP/account/action class; abuse guard on auth/connect endpoints.
  - [x] Per-user LLM/Gmail quota + daily/monthly cost budget; hard stop with user-visible state.
  - [x] Event/run retention policy on by default (configurable); deletion job.
  - [x] Audit log for every mutating action (who/when/what/why/result).
  - Implementation: sliding-window `RateLimiter` (`src/server/rate-limiter.ts`) with IP auth/action guard, per-user and per-account buckets, default rules, `429` + `Retry-After`; per-user `UsageLedger` (`src/core/usage-ledger.ts`, `data/usage.json` 0600) for daily/monthly LLM tokens, cost USD, and Gmail API calls with pre-run `402 budget_exceeded`, mid-run batch checks (`onUsage`/`checkBudget` hooks), per-Gmail-request quota enforcement, and `GET /api/usage` + `/api/status.usage`; retention defaults 30d events / 90d runs (including `data/runs.jsonl`) pruned on startup, every 6h, and via admin `POST /api/maintenance/retention`; request-scoped audit middleware records every mutating route attempt (success/error/denied/rate-limited) with ts/action/actor/ip/tenant/account/reason/result. Follow-ups: hosted Redis/Supabase-backed limiter + ledger (multi-instance), dashboard budget meters, tamper-evident audit storage.

- [x] **P0.5 OAuth & scope readiness**
  - [x] HTTPS redirect URIs on real domain(s); remove localhost-only assumption from product flow.
  - [x] PKCE for mobile/public clients; confidential-client flow for backend.
  - [x] Scope minimization plan (`gmail.readonly` for read-only beta vs `gmail.modify`/labels as needed); document why each scope is required.
  - [x] Google OAuth consent-screen verification checklist (privacy policy, terms, homepage, demo video, scope justification, test users).
  - Implementation: `src/tools/gmail/oauth.ts` validates redirect URIs (HTTPS required for non-loopback, `/auth/google/callback` path, no fragments/userinfo), generates PKCE S256 pairs, builds auth URLs with `state`/PKCE/scope profile, and builds token-exchange bodies for `confidential` (client secret) or `public` (PKCE-only, no secret) clients; Studio uses `GMAIL_REDIRECT_URI`/`StudioServerOptions.redirectUri` (required on non-loopback), stores the verifier with the single-use state, and exchanges codes with `code_verifier`; the CLI supports PKCE public or confidential clients and loopback redirects; `GMAIL_OAUTH_SCOPE_PROFILE=readonly` requests `gmail.readonly`, removes mutating tools, and blocks non-dry-run cleanup/approve/rollback/scheduler. Full plan + consent-screen checklist in `docs/oauth-setup.md`. Follow-ups: submit Google verification/CASA, shared pending-state store for multi-instance OAuth callbacks, native mobile deep-link client.

---

## 2. Phase 1 — Local production-grade MVP (single user, SQLite)

Goal: one user can safely triage real Gmail locally with clear manual controls.

- [x] **L2 Manual triage E2E (single user)**
  - [x] Connect Gmail account locally (`npm run auth:gmail -- --account=personal`).
  - [x] Dry-run triage from CLI/Studio (manual trigger only) shows records + policy reasons.
  - [x] Approve one label action in Studio; verify Gmail label applied.
  - [x] Undo/rollback the applied action; verify Gmail restored.
  - [x] Rerun same window; dedup prevents duplicate processing/mutations.
  - [x] Document exact commands/UI steps in `docs/manual-triage-e2e.md`.

- [x] **L3 LLM config for local + HF-compatible endpoint**
  - [x] `LlmClient` supports OpenAI-compatible endpoints (Ollama no-auth, bearer HF/OpenAI/vLLM/LM Studio, optional x-api-key gateways) via env config.
  - [x] Env-driven base URL/key/auth/path/timeout/model/provider; `.env.example` + config docs updated.

- [ ] **L4 Model eval gate**
  - [x] Eval harness ready for local/HF model runs (`npm run eval:trajectories` deterministic; `npm run eval -- --json --out=...` live classification report). Runbook: `docs/evals/README.md`.
  - [ ] Run live classification eval on local `qwen2.5:3b` and chosen HF 3B endpoint; record baseline reports.
  - [ ] Lock prompt/schema on regressions (safety/injection must stay green).

- [ ] **L5 Gmail scope minimization**
  - [ ] Keep only scopes needed for triage/label/approve/undo; document each scope.

- [ ] **L6 Local data safety**
  - [ ] Keep secrets out of logs/events; document local-only token-storage risk.
  - [ ] Add disconnect/purge-local-data path.

- [ ] **L7 Storage interface parity**
  - [ ] Keep `TriageStore` boundary clean for Postgres replacement.

- [ ] **L8 Dockerized Postgres test**
  - [ ] Add Postgres-backed store implementation + migration + integration tests proving parity with SQLite.

- [ ] **L9 Supabase-ready auth boundary (design, then implement)** — boundary shipped (`StudioPrincipal` / `StudioAuthenticator` + per-route tenant checks); Supabase Auth/JWT resolver implementation remains Phase 2.
  - [x] Define user/session -> tenant mapping; no client-supplied tenant trusted.

---

## 3. Phase 2 — Backend/platform (Vercel + Supabase, 1-user production)

- [ ] Convert backend to stateless Vercel handlers (no in-process scheduler/SSE state, no local `data/` writes). Manual trigger only.
- [ ] Supabase Postgres + RLS; migrations; service-role only in trusted server paths.
- [ ] Supabase Auth; bind Gmail account to user; protect every route; signed internal trigger endpoint.
- [ ] Vercel/Supabase/HF secrets in env; encrypt Gmail refresh tokens at rest; redact logs/events.
- [ ] HF Inference Endpoint (`Qwen/Qwen2.5-3B-Instruct` or validated 3B) with OpenAI-compatible chat, timeout/rate/spend cap.
- [ ] Gmail OAuth prod config (HTTPS Vercel redirect URI, consent screen, test-user/verification, minimal scopes).
- [ ] Safety controls: fail-closed mutations, idempotent manual trigger (DB lock), per-run budget/token/cost cap, audit log.
- [ ] Observability: health endpoint, structured errors/logs, failed-run visibility in UI.
- [ ] Prod smoke gate: sign in -> connect Gmail -> manual dry-run triage -> approve one label -> undo -> rerun dedup -> confirm no duplicate mutations.
- [ ] Separate Vercel web/client app, API-only, no secrets in client bundle.

## 4. Phase 3 — Android release (native app)

- [ ] Prereqs: Phase 2 complete; review/approve/undo, connect/disconnect, delete account/data, notifications; Google OAuth verification.
- [ ] Kotlin + Compose MVP (internal): sign-in, secure storage, Gmail connect deep link, triage queue/detail/approve/undo, settings, FCM, CI.
- [ ] Closed test: Data Safety/privacy/terms/delete-account links; 14+ days stable; crash-free >= 99.5%.
- [ ] Open test: clear “approval-gated triage assistant” positioning; cost/quota guardrails.
- [ ] Production staged rollout with rollback criteria.

## 5. Phase 4 — iOS release

- [ ] SwiftUI app over same API/contracts; Sign in with Google; Keychain; APNs; App Privacy labels; account deletion; TestFlight -> staged rollout.

## 6. Phase 5 — Agent platform expansion

- [ ] Agent SDK contract: manifest, scopes, tools, approval policy, eval suite, cost budget.
- [ ] New agents (separate, opt-in): calendar, Drive/files, notifications, tasks/reminders.
- [ ] Phone automations only via OS-approved APIs; sensitive actions always user-confirmed.

## 7. Technical debt / cross-cutting backlog

- [ ] Streaming completions (when gateway contract is ready).
- [ ] Harness-side circuit breaker / provider failover policy.
- [ ] MCP exposure for tool catalog.
- [ ] SBOM/provenance + npm publish decision (`bin` strategy, package name/scope).
- [ ] Move Studio dashboard to built frontend assets (current giant inline HTML string).
- [ ] Docker/deploy manifests + production reverse-proxy reference.
- [ ] General secret-redaction pass in persisted run records/events.

---

## Reference

- Detailed historical log: [`CHANGELOG.md`](./CHANGELOG.md)
- Gmail-specific phase history: [`GMAIL_ASSISTANT_AGENT_ROADMAP.md`](./GMAIL_ASSISTANT_AGENT_ROADMAP.md)
- Known gaps: [`docs/limitations.md`](./docs/limitations.md)
- Architecture: [`ARCHITECTURE.md`](./ARCHITECTURE.md)
- Decisions: [`docs/adr/`](./docs/adr/)
