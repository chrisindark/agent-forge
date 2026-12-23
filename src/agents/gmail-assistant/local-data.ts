/**
 * Shared local disconnect/purge flow (L6 / P0.3).
 *
 * One implementation used by Studio's account-remove routes and the CLI
 * (`auth:gmail --disconnect=<id|email>`):
 * - revoke the OAuth grant at Google (best-effort; failure is redacted/recorded)
 * - delete the encrypted account-store entry
 * - drop the tenant SQLite DB (records, runs, persisted events, checkpoints)
 * - report whether legacy `.env` bootstrap tokens still provide credentials
 * - optionally append a redacted audit entry
 */
import type { AuditLog } from "../../core/tracing/audit-log.js";
import { redactText } from "../../core/redact.js";
import { GmailAccountStore, type GmailEnvFallback } from "../../tools/gmail/account-store.js";
import { GmailClient } from "../../tools/gmail/gmail-client.js";
import { SqliteTriageStore } from "./storage/sqlite-store.js";
import type { TriageStore } from "./storage/types.js";

export interface DisconnectLocalGmailOptions {
  accountId: string;
  dataDir: string;
  accountStore?: GmailAccountStore;
  /** Existing store to use (Studio); when omitted a tenant SqliteTriageStore is created and closed. */
  store?: TriageStore;
  /** Environment fallback credentials (`GMAIL_REFRESH_TOKEN` / `GMAIL_ACCESS_TOKEN`). */
  env?: GmailEnvFallback;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  actor?: string;
  reason?: string;
  /** When provided, appends the disconnect audit entry (Studio records its own request-scoped entry). */
  auditLog?: AuditLog;
}

export interface DisconnectLocalGmailResult {
  accountId: string;
  removed: boolean;
  revoked: boolean;
  revokeError?: string;
  purged: boolean;
  purgeError?: string;
  envFallbackRemains: boolean;
  auditTs?: string;
}

export async function disconnectLocalGmailAccount(
  opts: DisconnectLocalGmailOptions,
): Promise<DisconnectLocalGmailResult> {
  const accountStore =
    opts.accountStore ??
    new GmailAccountStore({
      baseDir: opts.dataDir,
      encryptionKey: process.env.GMAIL_TOKEN_ENCRYPTION_KEY || undefined,
    });
  const env: GmailEnvFallback =
    opts.env ??
    ({
      GMAIL_REFRESH_TOKEN: process.env.GMAIL_REFRESH_TOKEN,
      GMAIL_ACCESS_TOKEN: process.env.GMAIL_ACCESS_TOKEN,
      GMAIL_CLIENT_ID: process.env.GMAIL_CLIENT_ID,
      GMAIL_CLIENT_SECRET: process.env.GMAIL_CLIENT_SECRET,
    } satisfies GmailEnvFallback);

  const creds = accountStore.resolveCredentials(opts.accountId, env);
  const tokenToRevoke = creds.refreshToken || creds.accessToken;
  let revoked = false;
  let revokeError: string | undefined;
  if (tokenToRevoke) {
    try {
      const revokeClient = new GmailClient({
        fetchImpl: opts.fetchImpl,
        timeoutMs: opts.timeoutMs ?? 15_000,
      });
      await revokeClient.revokeToken(tokenToRevoke);
      revoked = true;
    } catch (err) {
      revokeError = redactText(err instanceof Error ? err.message : String(err));
    }
  }

  const removed = accountStore.removeAccount(opts.accountId);

  let purged = false;
  let purgeError: string | undefined;
  const ownStore = !opts.store;
  const store = opts.store ?? new SqliteTriageStore({ baseDir: opts.dataDir });
  try {
    await store.dropTenant(opts.accountId);
    purged = true;
  } catch (err) {
    purgeError = redactText(err instanceof Error ? err.message : String(err));
  } finally {
    if (ownStore) {
      try {
        await store.close();
      } catch {
        // Best-effort close after purge attempt.
      }
    }
  }

  const envFallbackRemains = Boolean(
    (env.GMAIL_REFRESH_TOKEN && creds.refreshToken === env.GMAIL_REFRESH_TOKEN) ||
    (env.GMAIL_ACCESS_TOKEN && creds.accessToken === env.GMAIL_ACCESS_TOKEN),
  );

  const result: DisconnectLocalGmailResult = {
    accountId: opts.accountId,
    removed,
    revoked,
    ...(revokeError ? { revokeError } : {}),
    purged,
    ...(purgeError ? { purgeError } : {}),
    envFallbackRemains,
  };

  if (opts.auditLog) {
    const entry = opts.auditLog.record({
      action: "gmail_account.disconnect",
      actor: opts.actor ?? "local-admin",
      tenantId: opts.accountId,
      accountId: opts.accountId,
      reason: opts.reason ?? "operator_requested",
      result: purgeError ? "error" : "ok",
      revoked,
      ...(revokeError ? { revokeError } : {}),
      removed,
      purged,
      ...(purgeError ? { purgeError } : {}),
      envFallbackRemains,
    });
    result.auditTs = entry.ts;
  }

  return result;
}
