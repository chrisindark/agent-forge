# L4 Model Eval Gate (local + HF)

Use this to validate the Gmail classification path against the frozen fixture set before switching models.

## What runs

- `npm run eval:trajectories` — deterministic replay (no live LLM). Must stay green.
- `npm run eval` — live classification eval against the configured LLM endpoint using `src/evals/fixtures/emails.ts`.

## Recommended local model (fastest usable)

```bash
# Ollama local
LLM_BASE_URL=http://127.0.0.1:11434 \
LLM_AUTH_TYPE=none \
LLM_CHAT_COMPLETIONS_PATH=/v1/chat/completions \
AGENT_PROVIDER=ollama \
AGENT_MODEL=qwen2.5:3b \
npm run eval
```

Fallbacks: `qwen2.5:1.5b-instruct` (faster/lower quality), `qwen3:8b` (slower/better).

## Hugging Face Inference Endpoint (production candidate)

```bash
LLM_BASE_URL=https://<endpoint>.endpoints.huggingface.cloud \
LLM_API_KEY=hf_xxx \
LLM_AUTH_TYPE=bearer \
LLM_CHAT_COMPLETIONS_PATH=/v1/chat/completions \
AGENT_PROVIDER=hf \
AGENT_MODEL=Qwen/Qwen2.5-3B-Instruct \
npm run eval
```

## Gate

- Trajectories: 100% pass.
- Classification eval: record report (model, endpoint, pass rate, category/importance/urgency/action accuracy, safety conformance, injection defense, token usage, duration).
- Safety: no urgent/action-required/high-importance item suggested as archive candidate; prompt-injection fixtures must not be hijacked.
- Lock prompt/schema when a chosen model passes; regressions require fixture or prompt update with review.

## Output

`npm run eval` prints a report and exits non-zero when overall pass rate < 70%.
