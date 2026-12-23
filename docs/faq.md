# FAQ

## Does it need a live LLM to run tests?

No. `npm test` is hermetic and mock-based.

## Which LLM providers work?

Any OpenAI-compatible chat-completions endpoint. Configure with `LLM_BASE_URL`, `LLM_AUTH_TYPE`, `LLM_CHAT_COMPLETIONS_PATH`, `LLM_API_KEY`, and `AGENT_MODEL`.

## Why are Gmail mutations gated?

Safety. Mutating actions (label/apply/mark read/archive flows) require explicit approval/budget gates and default to dry-run.

## Where is run history stored?

Local Studio/triage state uses SQLite under `data/` by default (per tenant/account). Run traces are also recorded as JSONL traces.
