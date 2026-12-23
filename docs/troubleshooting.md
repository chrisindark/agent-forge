# Troubleshooting

## `LLM_API_KEY: required unless LLM_AUTH_TYPE=none`

Set `LLM_API_KEY` (or `GATEWAY_API_KEY` legacy alias) for bearer/x-api-key endpoints, or set `LLM_AUTH_TYPE=none` for local keyless endpoints like Ollama.

## `LLM endpoint unreachable...`

- Check `LLM_BASE_URL` and `LLM_CHAT_COMPLETIONS_PATH`.
- Confirm the endpoint is running (`curl` the base URL / health endpoint if available).
- For local Ollama, ensure `ollama serve` is running and the model is pulled.

## `401` / `403` from LLM endpoint

- Check `LLM_API_KEY` and `LLM_AUTH_TYPE` (`bearer` vs `x-api-key`).
- Confirm the model id is allowed by the provider.

## `429` / quota errors

Reduce batch size/concurrency, or raise provider quota. The Gmail cleanup runner retries transient 429/5xx with backoff.

## Gmail OAuth errors

- Confirm `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` are set.
- Re-run `npm run auth:gmail -- --account=personal`.
- For local Studio OAuth callback, use the configured localhost redirect URI.
