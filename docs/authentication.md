# Authentication

How the harness authenticates to an OpenAI-compatible LLM endpoint, and how
identity is scoped.

## LLM endpoint auth: `LLM_AUTH_TYPE`

`LlmClient` talks to `LLM_BASE_URL` + `LLM_CHAT_COMPLETIONS_PATH` and sends the
credential configured by `LLM_AUTH_TYPE`:

- `none` (default, for local endpoints such as Ollama) — no auth header.
- `x-api-key` — `X-API-Key: <LLM_API_KEY>`.
- `bearer` — `Authorization: Bearer <LLM_API_KEY>`.

When `LLM_AUTH_TYPE` is not `none`, a missing `LLM_API_KEY` (or the legacy
`GATEWAY_API_KEY` alias) is a `ConfigError` at load time — fail closed, no run
starts. `LLM_SEND_SERVICE_NAME=auto` sends `service_name` only when the auth
type is `x-api-key`; it can be forced on/off explicitly.

## Provider identity in request bodies

Some gateways accept `tenant_id` / `user_id` in the chat body, and those fields
may override the API-key/credential identity. The harness deliberately never
sends them:

- `LlmClient` builds the body from `ChatRequest` only — identity injection
  would happen via `extraBody`, and the agent wiring sets only an optional
  `service_name` (and `session_id` when configured).
- The committed env vars `AGENT_TENANT_ID` / `AGENT_USER_ID` exist for future
  use but are intentionally unused by default (see
  [CONFIGURATION.md](../CONFIGURATION.md)).

## Sessions (identity-adjacent)

`AGENT_SESSION_ID` is not authentication — it binds a cache scope and is sent
as `session_id` in the body when non-empty. See
[caching.md](./caching.md).

## Request identifiers are not credentials (ADR 0002)

- The harness mints per-call `X-Request-ID` (`af-<uuid>`) for correlation with
  provider logs — **not** for authorization.
- A gateway/LB may replace a client-supplied request ID; treat the echoed value
  as advisory until verified.
- A caller-supplied request ID must never grant trace access; tenant scoping is
  enforced server-side, not by knowing a recognizable ID.

## Gmail OAuth

Gmail account connection uses OAuth 2.0 with PKCE S256, single-use `state`,
validated redirect URIs (HTTPS for non-loopback hosts), and least-privilege
scope profiles (`gmail.modify` for triage, `gmail.readonly` for read-only
beta). Public/mobile clients use PKCE without a secret; the backend uses the
confidential-client flow with `GMAIL_CLIENT_SECRET` server-side. Setup,
scope justifications, and the Google verification checklist are in
[oauth-setup.md](./oauth-setup.md).

## Studio control plane

Studio has a loopback **local-admin** mode (optional shared `STUDIO_AUTH_TOKEN`)
and a pluggable per-user mode via `StudioServerOptions.authenticator`, which
returns a `StudioPrincipal` (`userId`, authorized `tenantIds`, optional admin)
per request. Public/non-loopback binds require an authenticator; every
tenant-scoped route checks the session's authorized tenants, and global traces
plus the in-process scheduler are admin-only. The Supabase Auth/JWT verifier
that will back this hook is Phase 2 work. See [SECURITY.md](../SECURITY.md) for
the full threat model and current gaps.
