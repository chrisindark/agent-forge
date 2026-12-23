# Gmail OAuth Setup, Scope Minimization & Verification Checklist (P0.5)

How Agent Forge connects Gmail accounts safely in local and hosted deployments.
Configuration reference: [CONFIGURATION.md](../CONFIGURATION.md). Threat model:
[SECURITY.md](../SECURITY.md).

## 1. Redirect URIs (local vs production)

Google requires the `redirect_uri` in the authorization request and token
exchange to exactly match an **Authorized redirect URI** on the OAuth client.

| Deployment | Redirect URI | Notes |
| --- | --- | --- |
| Local Studio (`npm run studio`) | `http://localhost:<port>/auth/google/callback` (default) | The port is the actual Studio port (e.g. `http://localhost:3833/auth/google/callback`). Add that exact URI to Google Cloud Console. Loopback `http://localhost` is allowed for local dev. |
| Local CLI (`npm run auth:gmail`) | `http://localhost:3000/auth/google/callback` (default) | Override with `GMAIL_REDIRECT_URI=http://localhost:<port>/auth/google/callback`. The CLI only listens for loopback `http` callbacks; use hosted Studio for a real-domain callback. |
| Hosted/public Studio | `GMAIL_REDIRECT_URI=https://<your-domain>/auth/google/callback` | **Required** when Studio is bound to a non-loopback host. Must be `https://` (except loopback), no fragment/userinfo, and the path must be `/auth/google/callback`. |

Validation rules implemented in `src/tools/gmail/oauth.ts`:

- Absolute `https://` URL (or `http://` only for `localhost` / `127.0.0.1` / `[::1]`).
- No embedded credentials (`user:pass@`) and no `#fragment`.
- Studio requires the pathname `/auth/google/callback` (the only callback route it serves).
- A configured redirect URI is validated at `StudioServer` construction (fail fast).
- The exact URI used to build the auth URL is stored with the single-use OAuth
  `state` and reused for the token exchange, so a changed config cannot split
  the flow.

Do not use wildcard or `http://` redirect URIs on a real domain. In Google
Cloud Console → APIs & Services → Credentials → your OAuth 2.0 Client ID, add
both the local dev URI (for development) and the production HTTPS URI to the
appropriate client(s).

## 2. Client types: confidential backend vs public PKCE

Both flows use PKCE (RFC 7636, `S256`):

- `code_verifier` = 32 random bytes, base64url (no padding).
- `code_challenge` = `BASE64URL(SHA-256(code_verifier))`.
- `code_challenge_method=S256` is sent on the authorization URL; the verifier
  is sent on the token exchange and never appears in the browser URL.
- `state` is a random UUID, single-use, expires after 15 minutes in Studio; the
  CLI verifies the returned state before exchanging the code.

Client modes (`GMAIL_OAUTH_CLIENT_TYPE`):

- **`confidential`** (default, hosted Studio backend): the server keeps
  `GMAIL_CLIENT_SECRET` server-side and sends it on the token exchange in
  addition to the PKCE verifier. The browser sees only the auth URL (with
  `client_id`, `redirect_uri`, `state`, `code_challenge`). Studio requires
  `GMAIL_CLIENT_ID` + `GMAIL_CLIENT_SECRET`.
- **`public`** (mobile/desktop/PKCE-only clients): no client secret is used;
  the token exchange relies on PKCE. The CLI `auth:gmail` helper automatically
  uses public mode when `GMAIL_CLIENT_SECRET` is absent, or when
  `GMAIL_OAUTH_CLIENT_TYPE=public` is set (use this when the client cannot
  protect a secret). Never embed a confidential client secret in a browser,
  mobile app, or public bundle.

Token exchange body construction is centralized in `buildTokenExchangeBody()`;
public mode omits `client_secret`, confidential mode requires it.

## 3. Scope minimization plan

Scope profiles are selectable with `GMAIL_OAUTH_SCOPE_PROFILE`
(`modify` default, `readonly` beta) via `src/tools/gmail/oauth-scopes.ts`.
Switching profiles changes the requested scopes — existing stored tokens keep
their old grant, so **disconnect/reconnect** after changing the profile.

| Profile | Scope(s) requested | Why it is required | Not granted |
| --- | --- | --- | --- |
| `modify` (default triage) | `https://www.googleapis.com/auth/gmail.modify` | Read message metadata/content for classification, create/apply triage labels, archive by removing `INBOX`, mark read/unread for explicitly approved actions, and approve and undo/rollback approved actions via the same label/read-state operations. | No sending/composing, no permanent deletion, no settings/filters/forwarding, no contacts, no Drive. |
| `readonly` (beta preview) | `https://www.googleapis.com/auth/gmail.readonly` | Read threads/metadata and run read-only triage previews without changing the mailbox. | No label/archive/read-state changes. Mutating tools are not registered; non-dry-run cleanup, approve, rollback, and non-dry-run scheduler starts are refused with `400`. |

Notes:

- `https://www.googleapis.com/auth/gmail.labels` was removed: it is a subset
  of `gmail.modify`, so requesting it separately was redundant.
- No `gmail.send`, `gmail.compose`, `gmail.insert`, `gmail.settings.*`,
  `mail.google.com`, `userinfo.email`, `userinfo.profile`, or
  `openid`/`contacts` scopes are requested. The Gmail `users.getProfile` email
  lookup works with either Gmail scope above.
- Least-privilege review checklist for any new tool: does it need read only
  (`gmail.readonly`), or mailbox mutation (`gmail.modify`)? Keep `modify`
  limited to label/archive/read-state; sending and deletion require a new
  explicit scope decision and user approval.

## 4. Google OAuth consent-screen verification checklist

For production use outside test users, Google (Workspace Marketplace / Cloud
Console) requires an OAuth consent screen configuration and, for restricted
Gmail scopes, verification + a security assessment. Prepare:

- [ ] **App identity**: public app name, support email, app logo, developer
      contact email in Google Cloud Console → OAuth consent screen.
- [ ] **Authorized domains**: verify your production domain (Search Console /
      Google site verification) and list it under Authorized domains.
- [ ] **Homepage URL**: public HTTPS homepage describing Agent Forge.
- [ ] **Privacy Policy URL**: public HTTPS policy describing what Gmail data
      is read, how it is stored (encrypted tokens, tenant-scoped triage DB),
      retention/deletion (`disconnect` revokes tokens and purges tenant data),
      and compliance with the Google API Services User Data Policy including
      Limited Use requirements.
- [ ] **Terms of Service URL**: public HTTPS terms (if required by your
      deployment/workspace).
- [ ] **Scopes & justifications**: add the exact scopes from §3 only; write a
      per-scope justification (e.g. `gmail.modify`: “read mailbox threads to
      classify and apply user-approved triage labels/archive/read state”;
      `gmail.readonly`: “read-only preview mode”). Remove any unused scopes.
- [ ] **Demo video**: screen recording showing OAuth consent, connecting an
      account, a dry-run triage, approving one action, rolling it back, and
      disconnecting/purging the account (Google reviewers need to see each
      restricted scope in use).
- [ ] **Test users**: while the app is in Testing mode, add your own/test
      Google accounts under Test users; complete end-to-end verification with
      those accounts before requesting publishing.
- [ ] **Client separation**: separate OAuth clients for local dev and
      production; production redirect URIs are HTTPS only; confidential client
      secret stored in a server secret manager (e.g. Vercel/Supabase secrets),
      never shipped to clients.
- [ ] **Security assessment**: `gmail.readonly` / `gmail.modify` are Google
      restricted scopes; production verification requires a third-party
      security assessment (CASA) for apps handling restricted scopes. Budget
      and schedule this before public launch. If not yet complete, keep the
      app in Testing mode with test users (or use internal Workspace apps).
- [ ] **Token/data controls**: show that tokens are encrypted at rest and
      deletable; verify `disconnect` revokes the grant and purges tenant data;
      document retention defaults (30d events / 90d runs) in the privacy
      policy.

## 5. Environment example

```ini
GMAIL_CLIENT_ID=<id>.apps.googleusercontent.com
GMAIL_CLIENT_SECRET=<secret>                 # confidential backend only
GMAIL_REDIRECT_URI=https://app.example.com/auth/google/callback
GMAIL_OAUTH_SCOPE_PROFILE=modify             # or readonly
GMAIL_OAUTH_CLIENT_TYPE=confidential         # or public (PKCE-only, no secret)
GMAIL_TOKEN_ENCRYPTION_KEY=<32-byte key>     # required in production
```

Local dev fallback when `GMAIL_REDIRECT_URI` is unset:
`http://localhost:<actual-port>/auth/google/callback` (Studio) or
`http://localhost:3000/auth/google/callback` (CLI). A non-loopback Studio
without `GMAIL_REDIRECT_URI` refuses to start the connect flow (`400`) and a
non-loopback server without `StudioServerOptions.authenticator` rejects API
requests (`401`).
