# Manual Gmail Triage E2E (L2, local single-user)

Manual smoke flow for the local SQLite + Studio/CLI setup. No cron/scheduler required. Default is dry-run; mutations require explicit approval.

## Prereqs

- Node 20+, repo deps installed (`npm install`), `.env` configured (gateway/model + Gmail OAuth client vars as needed).
- Gmail OAuth client credentials available (`GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET` in `.env` or env).
- For Studio approve: local server only (`127.0.0.1` default). Optional `STUDIO_AUTH_TOKEN` if you want token auth.

## 1) Connect Gmail account (local)

```bash
npm run auth:gmail -- --account=personal
```

- Opens browser OAuth flow; stores encrypted account tokens locally under `data/` (local-only dev storage; do not commit). Legacy `.env` tokens are no longer auto-written.
- Verify: `npm run studio` then check active account, or `GET /api/accounts`.
- Disconnect/purge later with Studio account-remove or `npm run auth:gmail -- --disconnect=<id|email>` (see [local-data-safety.md](./local-data-safety.md)).

## 2) Dry-run triage (manual trigger)

CLI (recommended for deterministic smoke):

```bash
npm run cleanup:inbox -- --account=personal --batch=10 --limit=10 --dry-run
```

Expected:
- Exit 0; JSON/report shows `dryRun: true`, `totalScanned/Processed/Skipped`, category summary.
- No Gmail labels modified.
- Records/checkpoint written to local tenant SQLite (`data/tenants/<tenantId>/triage.db`).

Studio:
```bash
npm run studio
# open http://127.0.0.1:3000
# select account -> run cleanup with Dry Run checked
```

## 3) Review + approve one label action

In Studio:
- Open triage records; confirm policy reason/labels.
- Click **Approve** on one `dry_run` record.
- Expected: API returns ok; record becomes `applied`; Gmail shows the approved label(s). If the record was not inbox-retained, INBOX removal is applied only as part of that approved action.

Safety note:
- Approve endpoint is an explicit human action and runs through the ToolExecutor approval/budget gate.
- Non-dry-run batch apply is also gated (explicit operator approval+budget). Missing approval => blocked/fail-closed, not silent mutation.

## 4) Undo / rollback

Studio:
- Use **Rollback** for the message (or rollback run).

CLI:
```bash
npm run rollback -- --tenant=personal --message=<messageId>
# or
npm run rollback -- --tenant=personal --run=<runId>
```

Expected:
- Gmail labels restored to pre-action state for rolled-back records.
- Record/run rollback state updated in local SQLite.

## 5) Rerun same window (dedup)

Run the same dry-run command again:

```bash
npm run cleanup:inbox -- --account=personal --batch=10 --limit=10 --dry-run
```

Expected:
- `Deduplicated/Skipped` increases for already-processed messages.
- No duplicate label mutations; no duplicate applied records for same message.

## Quick failure checks

- Mutating tool without approval/budget: rejected (`approval_rejected`, fail-closed).
- Non-dry-run without gate: blocked (record/error surfaced; no Gmail mutation).
- Auth missing: cleanup command exits with actionable “credentials not configured” message.

## Evidence to capture for L2 sign-off

- Command outputs (dry-run, apply/approve, rollback, rerun dedup).
- Screenshot/log of Studio record status transition `dry_run -> applied -> rolled_back` (as applicable).
- Confirmation in Gmail UI for one approved label and one rollback.
