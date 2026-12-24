# Configuration

Agent Forge is configured through environment variables (or a local `.env` loaded
by the demo/smoke entry points). `loadConfig()` validates the full shape at
startup and throws a `ConfigError` that lists every invalid field at once.

## LLM endpoint

| Variable | Default | Required | Notes |
|---|---:|:---:|---|
| `LLM_BASE_URL` | `http://127.0.0.1:11434` | no | Base URL for the OpenAI-compatible chat endpoint. |
| `LLM_API_KEY` | — | conditional | API key for the LLM endpoint. Required unless `LLM_AUTH_TYPE=none`. `GATEWAY_API_KEY` is accepted as a legacy alias. |
| `LLM_AUTH_TYPE` | `none` | no | `none`, `bearer`, or `x-api-key`. |
| `LLM_CHAT_COMPLETIONS_PATH` | `/v1/chat/completions` | no | Chat completions path. |
| `LLM_TIMEOUT_MS` | `120000` | no | Per-call LLM timeout in milliseconds. |
| `LLM_SEND_SERVICE_NAME` | `auto` | no | `auto|true|false`. Sends `service_name` (from `AGENT_PROVIDER`) in chat body for gateways that require it; `auto` enables only for `x-api-key` mode. |

Legacy aliases: `GATEWAY_URL` maps to `LLM_BASE_URL` and `GATEWAY_API_KEY` maps to `LLM_API_KEY` when the `LLM_*` vars are unset.

## Agent / model

| Variable | Default | Required | Notes |
|---|---:|:---:|---|
| `AGENT_PROVIDER` | `ollama` | no | Provider name; sent as `service_name` only when `LLM_SEND_SERVICE_NAME` enables it. |
| `AGENT_MODEL` | `qwen2.5:3b` | no | Model id requested from the configured endpoint. |
| `AGENT_TENANT_ID` | — | no | Optional tenant scope metadata. |
| `AGENT_USER_ID` | `ops-agent` | no | User scope metadata. |
| `AGENT_SESSION_ID` | — | no | Optional session id for providers/gateways that support session-scoped caching. |

## Loop / tool limits

| Variable | Default | Required | Notes |
|---|---:|:---:|---|
| `MAX_STEPS` | `8` | no | Hard cap on agent loop iterations (each tool round counts). |
| `TEMPERATURE` | `0.2` | no | Sampling temperature, `0..2`. |
| `MAX_TOKENS` | `1024` | no | `max_tokens` per completion. |
| `TOOL_TIMEOUT_MS` | `10000` | no | Per-tool execution timeout (ms). A timed-out tool returns `timeout`, not a hang. |
| `RUN_BUDGET_TOKENS` | `50000` | no | Hard cap on total tokens across a run. |

## Studio

| Variable | Default | Required | Notes |
|---|---:|:---:|---|
| `STUDIO_AUTH_TOKEN` | — | no | Shared bearer token for Studio routes (except dashboard shell and `/auth/google/callback`). Leave blank for local-only use. |

## Gmail

| Variable | Default | Required | Notes |
|---|---:|:---:|---|
| `GMAIL_CLIENT_ID` | — | for OAuth | Google OAuth client id. |
| `GMAIL_CLIENT_SECRET` | — | for OAuth | Google OAuth client secret. |
| `GMAIL_REDIRECT_URI` | — | optional (required for public/non-loopback Studio) | OAuth redirect URI. Local Studio/CLI fall back to `http://localhost:<port>/auth/google/callback`; non-loopback hosts must use `https://` and the path must be `/auth/google/callback`. |
| `GMAIL_OAUTH_SCOPE_PROFILE` | `modify` | optional | `modify` requests `gmail.modify` (triage labels/archive/read state); `readonly` requests `gmail.readonly` and disables mutating tools/non-dry-run flows. Reconnect after changing. |
| `GMAIL_OAUTH_CLIENT_TYPE` | `confidential` | optional | `confidential` sends `GMAIL_CLIENT_SECRET` on token exchange (backend); `public` uses PKCE only and omits the secret. Both flows use PKCE S256. |
| `GMAIL_REFRESH_TOKEN` | — | optional | Legacy single-account bootstrap token. |
| `GMAIL_ACCESS_TOKEN` | — | optional | Legacy single-account bootstrap token. |
| `GMAIL_TOKEN_ENCRYPTION_KEY` | — | in production | AES-256-GCM key for encrypting Gmail OAuth tokens at rest (`enc:v1:...` envelopes). Accepts base64-32, hex-64, or a passphrase hashed with SHA-256. Required when `NODE_ENV=production`; local dev falls back to an auto-generated 0600 `data/.gmail-token.key`. |
| `DATABASE_URL` | — | for hosted/Postgres | Runtime Postgres connection (Supabase transaction pooler URL for the `agent_forge_app` role). Server-only. |
| `MIGRATION_DATABASE_URL` / `DIRECT_URL` | — | for migrations | Direct/session Postgres URL (port 5432) used by `npm run db:migrate`; falls back to `DIRECT_URL`/`DATABASE_URL`. |
| `APP_DB_ROLE` | `agent_forge_app` | optional | Non-superuser runtime role (`NOBYPASSRLS`, no DDL). |
| `APP_DB_PASSWORD` | — | for `db:set-role-password` | Password set on `APP_DB_ROLE` via `npm run db:set-role-password`; weak/default values are rejected. |
| `DATABASE_SSL` | `require` | optional | `disable` / `require` / `verify-full`. |
| `DATABASE_SSL_REJECT_UNAUTHORIZED` | `true` | optional | TLS certificate verification for DB connections. |
| `DATABASE_SSL_ROOT_CERT` | — | optional | Root CA PEM for `verify-full` DB connections. |
| `PG_POOL_MAX` / `PG_POOL_IDLE_TIMEOUT_MS` | `5` / `10000` | optional | Postgres pool sizing (use 1/instance on serverless). |
| `SUPABASE_URL` | — | for Supabase Auth | Project URL; derives JWKS `/auth/v1/.well-known/jwks.json` and issuer `/auth/v1`. |
| `SUPABASE_JWKS_URL` / `SUPABASE_JWT_ISSUER` | — | optional overrides | Explicit JWKS URL/issuer overrides. |
| `SUPABASE_JWT_AUDIENCE` | `authenticated` | optional | Expected JWT `aud`. |
| `SUPABASE_JWT_ALGORITHMS` | `ES256,RS256` | optional | Accepted JWT algorithms (JWKS asymmetric keys; HS256 legacy not enabled by default). |
| `SUPABASE_AUTH_ENABLED` | `false` | optional | When `true`, `scripts/studio.ts` wires the Supabase authenticator (requires `DATABASE_URL`). |
| `SUPABASE_SECRET_KEY` / `SUPABASE_SERVICE_ROLE_KEY` | — | server-only | Supabase admin/service credentials; trusted server/deploy paths only, never in clients. |
| `PLATFORM_ADMIN_USER_IDS` | — | optional | Comma-separated Supabase user ids granted platform-admin (`isAdmin`) privileges. |

## Notes

- `.env` is for local/dev only. Never commit secrets.
- `LLM_*` is the primary config. `GATEWAY_*` exists only as a backward-compat alias.
- The agent runtime is provider-agnostic; any OpenAI-compatible chat completions endpoint can be used by setting URL/auth/path/model.
