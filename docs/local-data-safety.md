# Local Data Safety, Secret Handling & Local Purge (L6)

What Agent Forge stores locally, what protects it, the **local-only token-storage
risk**, and how to disconnect/purge an account or wipe local data.

Related: [SECURITY.md](../SECURITY.md), [limitations.md](./limitations.md),
[oauth-setup.md](./oauth-setup.md), [authentication.md](./authentication.md).

## What is stored locally (`.gitignore`d under `data/`)

| Artifact | Contents | Protection / notes |
| --- | --- | --- |
| `data/gmail-accounts.json` | Per-account OAuth tokens (`enc:v1:` envelopes), labels, email addresses, active account | AES-256-GCM encrypted tokens, atomic write, file mode 0600. Legacy plaintext migrated on load. |
| `data/.gmail-token.key` | Local dev auto-generated encryption key | 0600, stored **beside** the encrypted tokens. Refused when `NODE_ENV=production` (an explicit `GMAIL_TOKEN_ENCRYPTION_KEY` is required there). |
| `data/<tenant>/triage.db` (or `data/tenants/<tenant>/triage.db`) | Processed-message records (subject/sender/category/reason/status), checkpoints, run summaries (`triage_runs`), persisted `AgentEvent`s (`run_events`) | SQLite; tenant-scoped. Email bodies/prompts are not stored in events; records may contain short model reasons/subjects. |
| `data/runs.jsonl` | Global redacted `RunRecord` traces (tool calls, errors, usage) | Secret redaction applied; no prompt-bearing `llm.call` fields. Retention (Studio default 90d). |
| `data/audit.jsonl` | Redacted audit entries for mutating actions | 0600, append-only JSONL; not tamper-evident; no default rotation. |
| `data/usage.json` | Per-user daily/monthly token, cost, Gmail-call counters | 0600. |
| `data/gmail-accounts.json` backups / `data/` copies | Same as above | Not managed by the app; protect/encrypt backups. |
| `.env` | LLM/Gmail/Studio secrets; optional legacy `GMAIL_REFRESH_TOKEN`/`GMAIL_ACCESS_TOKEN` | Operator-managed plaintext; never commit. `auth:gmail` no longer writes tokens into `.env` automatically. |

## Local-only token-storage risk (read this)

- **Encryption at rest is only as strong as the local key.** In local dev the
  AES-256-GCM key lives in `data/.gmail-token.key` beside the ciphertext. Anyone
  who can read the `data/` directory (same OS user, stolen laptop with an
  unlocked session, copied backup, cloud-synced folder) can decrypt Gmail
  tokens. It protects against casual plaintext leakage, not host compromise.
- **Production requires an explicit key** (`GMAIL_TOKEN_ENCRYPTION_KEY`, fail
  closed when absent) and should store it in a secret manager / KMS, never in
  the deployed filesystem. `TokenCipher` is injectable for a KMS/OS-keychain
  adapter, but no OS keychain or key-rotation flow exists yet.
- **Legacy `.env` bootstrap tokens are plaintext** (`GMAIL_REFRESH_TOKEN`,
  `GMAIL_ACCESS_TOKEN`). They override/merge into the `personal` account and
  cannot be deleted by the app. Remove them from `.env` and revoke/reconnect if
  you used them; `auth:gmail --disconnect` and Studio report
  `envFallbackRemains` when they are still present.
- **Local filesystem hygiene:** keep `data/` out of git (already ignored),
  limit OS permissions (`chmod 700 data`, files 0600), use full-disk
  encryption, avoid syncing `data/` to consumer cloud storage, and do not copy
  `data/` into shared backups without encrypting them.
- **`STUDIO_AUTH_TOKEN` and `StudioAuthenticator`** protect the control-plane
  endpoint; they do not encrypt local files at rest.
- **Scope/least-privilege limit the blast radius:** `modify` requests only
  `gmail.modify` (no send/delete); `readonly` beta requests only
  `gmail.readonly`; see [oauth-setup.md](./oauth-setup.md). Disconnect revokes
  the OAuth grant at Google (best-effort; works offline locally by deleting
  tokens/DB, but Google-side revocation may need a retry when back online).

## Keeping secrets out of logs, events, records, and errors

- `lint`/`test`/CI never use live credentials; tests are hermetic.
- `redactText` / `redactValue` (`src/core/redact.ts`) strip credential-shaped
  values and sensitive keys. Applied to:
  - `AgentEvent` payloads (`EventPublisher`) and persisted `RunTracer` records
    (`data/runs.jsonl`),
  - triage/workflow/rollback persisted error strings,
  - LLM/Gmail error messages (`LlmClient`, `GmailError`),
  - Studio error responses, console errors, scheduler errors, auth callback
    errors, audit entries, and CLI error messages.
- `llm.call` events drop prompt-bearing fields (`intent`/`query`/`raw`).
- Gmail tokens are never returned by Studio APIs (`GmailAccountSummary` is
  stripped) and are not logged by account-store/OAuth flows.
- Redaction is pattern-based and heuristic — do not intentionally log secrets
  or add secret-bearing event fields; review new tools/events.
- Audit entries use metadata only (actor, action, tenant/account ids, reason,
  result, status, redacted errors), not message bodies.

## Disconnect / purge local data

### Studio

`POST /api/accounts/remove {"accountId": "<id>"}` or
`DELETE /api/accounts/<id>`:

1. Refuses while a cleanup run or the scheduler is active for that tenant.
2. Revokes the refresh/access token at Google (`oauth2.googleapis.com/revoke`,
   best-effort; failures are redacted/recorded).
3. Deletes the encrypted account-store entry.
4. Purges the tenant SQLite DB (records, runs, persisted events, checkpoints)
   and drops cached profile/SSE state.
5. Appends a redacted `gmail_account.disconnect` audit entry.

### CLI

```bash
npm run auth:gmail -- --list
npm run auth:gmail -- --disconnect=<id|email>
```

Uses the same shared purge flow as Studio (`src/agents/gmail-assistant/local-data.ts`),
writes to `data/audit.jsonl`, and prints whether `.env` bootstrap tokens remain.

### What disconnect removes vs what remains

- **Removed:** stored OAuth tokens/account entry, tenant SQLite DB (records,
  runs, run events, checkpoints), in-memory profile/SSE state for the account.
- **Remains until separately handled:** Google grant (revoked best-effort — if
  revocation failed/offline, retry or revoke from Google Account settings),
  legacy `.env` tokens (remove manually), global `data/runs.jsonl` (redacted
  traces, not tenant-keyed; Studio retention prunes at 90d), `data/audit.jsonl`
  (audit trail; not tenant-purged), `data/usage.json` counters, other accounts,
  and external backups/snapshots.

### Full local wipe

Stop Studio/daemon(s), remove `data/` (removes encrypted account store, local
encryption key, tenant DBs, run traces, audit/usage files), and remove secrets
from `.env` (`GMAIL_*`, `LLM_API_KEY`, `STUDIO_AUTH_TOKEN`, etc.). You will need
to reconnect accounts and re-run triage. If the machine or backups are
compromised, also revoke the Google app grant from your Google Account.
