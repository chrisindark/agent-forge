# Rate Limiting

How the harness behaves under quota pressure and around timeouts. Error
taxonomy reference: [troubleshooting.md](./troubleshooting.md).

## Quota rules on the gateway side

- Default: **10 RPM / 20 000 TPM** per tenant/provider/model — far below what a
  multi-step agent loop needs. Raise a rule *before* looping.
- Quota is `min()` across **all matching rules** — an old narrow rule on a
  broad scope will silently bind you even after you add a generous one. The M1
  provisioning hit exactly this: a pre-existing 9-RPM rule scoped to tenant
  `dev` did *not* bind `acme`, but that was luck of scoping; verify rules
  rather than assume a single matching row.
- Effective limits for the M0/M1 setup (rule 131): tenant `acme`, provider
  `groq`, model `openai/gpt-oss-20b` → **60 RPM / 200 000 TPM**.
- Exceeding RPM/TPM → `429`. Prepaid budget exhausted → `402`.

## Harness behavior per status (SPEC §11)

| Status | Meaning | Harness behavior |
| --- | --- | --- |
| `401`/`403` | Missing/invalid key | `GatewayError{kind:"auth"}`, `.fatal === true` — fail fast |
| `429` | RPM/TPM exceeded | `kind:"quota"`; `retryAfterMs` parsed from `Retry-After` (seconds or HTTP-date); conservative backoff — the gateway already retries + falls back internally, the harness backs off rather than double-retrying aggressively |
| `402` | Prepaid budget exhausted | `kind:"budget"`, fatal — stop the run |
| `400`/`422` | Validation / model not in allowlist | `kind:"validation"`, fatal — surface the server `detail` |
| `503` | Provider *and* fallback failed | `kind:"unavailable"` — backoff, then abort the run |
| other 5xx | transient | `kind:"transient"` — limited retries with jitter |

`parseRetryAfterMs` handles both forms; the parsed ms are exposed as
`GatewayError.retryAfterMs` for callers to retry with. `LlmClient` does not
retry automatically on its own (the cleanup runner adds its own backoff loop
for rate-limit failures).

## Timeouts stack at three levels

| Layer | Who enforces | Default | Notes |
| --- | --- | --- | --- |
| LLM call | `LlmClient` | **120 s** | long enough for a tool turn that chains provider calls (SPEC §14). |
| Gmail API call | `GmailClient` | 15 s | `TOOL_TIMEOUT_MS` may cut tool calls shorter |
| Tool execution | `ToolExecutor` (deadline race + linked signal) | `TOOL_TIMEOUT_MS` = 10 s | per-tool `ToolDef.timeoutMs` override; produces `timeout` outcome, never throws; aborts cooperative handler I/O |

Abort cooperation is real plumbing, not decoration: an `AbortSignal` cancels
between loop steps, during LLM calls (HTTP abort), and inside tool executors
(`Promise.race` abort arm). See [concepts.md](./concepts.md) for the stop
order.

## Avoiding self-inflicted 429s

1. **Budget with RPM, not just tokens.** A step loop with `MAX_STEPS=8`
   at 10 RPM quota cannot complete in a minute — it will 429 by design.
2. **Don't parallelize runs against the same tenant key** without checking
   aggregate RPM.
3. **Treat `429` differently from other backoff** — quota errors mean the
   gateway is *throttling you deliberately*; aggressive jittered retries make
   it worse and can burn TPM on rejected calls.
4. **Keep the harness backoff conservative** — re-read (SPEC §11): the gateway
   already retries providers internally; your retry is a second layer and must
   not multiply pressure.

## Studio public-safety limits (P0.4)

Studio also enforces its own limits in front of provider usage:

- **Request rate limits** (`src/server/rate-limiter.ts`, in-process sliding
  window): IP action bucket, IP auth-attempt bucket, per-user/action bucket,
  and per-account/action bucket. Defaults (`DEFAULT_STUDIO_RATE_LIMITS`):
  read 600/min, auth 600/min, mutation 120/min, accounts 60/min, connect
  20/15min, cleanup 30/10min, approve 60/min, rollback 30/min, scheduler
  30/min, reap 30/min. Override via `StudioServerOptions.rateLimits`.
  Exceeded requests return `429` with `Retry-After` and are audited.
- **Per-user usage quotas & budgets** (`UsageLedger`, `data/usage.json` 0600):
  daily/monthly LLM tokens, estimated cost USD, and Gmail API calls. Defaults
  (`DEFAULT_USAGE_LIMITS`): 500k tokens / $5 / 10k Gmail calls daily;
  5M tokens / $50 / 100k Gmail calls monthly. Override via
  `StudioServerOptions.usageLimits`. Exhaustion returns `402 budget_exceeded`
  with usage/violations, stops cleanup between batches, and blocks Gmail
  requests before they are issued. Inspect `GET /api/usage` or
  `/api/status.usage`.
- **Retention on by default:** Studio prunes events older than 30 days and runs
  older than 90 days on startup, every 6 hours, and via admin
  `POST /api/maintenance/retention`.

Rate-limit and usage state is in-process/local (resets on restart, not shared
across instances); hosted deployments will move these backends to
Redis/Supabase in Phase 2.

## Not yet implemented (honest)

Per-call automatic retry/backoff is **not** wired in LlmClient yet (the
classification, `fatal` logic, and Retry-After parsing are — see
`src/core/errors.ts`). The Gmail daemon applies its own exponential backoff;
the core loop does not. Until then, a 429
bubbles out of `chat()` as a `GatewayError` and a loop running with default
options surfaces it via `AgentResult.error`.
