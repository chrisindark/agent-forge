/**
 * Gmail OAuth scope selection and justifications (P0.5).
 *
 * Profiles:
 * - `modify` (default): `gmail.modify` — read metadata/content plus label,
 *   archive (INBOX label), and read/unread state changes with human approval.
 *   It does not allow sending or permanent deletion. `gmail.labels` is a
 *   subset of `gmail.modify`, so requesting it separately is redundant.
 * - `readonly` (beta): `gmail.readonly` — classify and triage-preview without
 *   any Gmail mutation. Non-dry-run paths and mutating tools are disabled.
 *
 * No other OAuth scopes are requested (no send, delete, contacts, Drive, or
 * userinfo scopes); the Gmail profile endpoint works with either Gmail scope.
 */
export const GMAIL_OAUTH_SCOPE_MODIFY = "https://www.googleapis.com/auth/gmail.modify";
export const GMAIL_OAUTH_SCOPE_READONLY = "https://www.googleapis.com/auth/gmail.readonly";

export const GMAIL_OAUTH_SCOPES = [GMAIL_OAUTH_SCOPE_MODIFY] as const;
export const GMAIL_OAUTH_SCOPE_STRING = GMAIL_OAUTH_SCOPES.join(" ");

export type GmailScopeProfile = "modify" | "readonly";

export const GMAIL_SCOPE_PROFILES: Record<GmailScopeProfile, readonly string[]> = {
  modify: [GMAIL_OAUTH_SCOPE_MODIFY],
  readonly: [GMAIL_OAUTH_SCOPE_READONLY],
};

export const GMAIL_OAUTH_SCOPE_REASONS: Record<string, string> = {
  [GMAIL_OAUTH_SCOPE_MODIFY]:
    "Read Gmail threads, manage Agent Forge triage labels, and mark read/unread for approved triage actions. Does not grant send or permanent delete.",
  [GMAIL_OAUTH_SCOPE_READONLY]:
    "Read Gmail threads/metadata for read-only triage preview without modifying the mailbox (read-only beta).",
};

export function resolveGmailOAuthScopes(profile: GmailScopeProfile = "modify"): readonly string[] {
  return GMAIL_SCOPE_PROFILES[profile];
}

export function gmailOAuthScopeString(profile: GmailScopeProfile = "modify"): string {
  return resolveGmailOAuthScopes(profile).join(" ");
}
