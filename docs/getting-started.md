# Getting started

## Prerequisites

- **Node.js 20+** (ES2022/ESM; see `engines` in `package.json`)
- npm
- A running OpenAI-compatible LLM endpoint for live runs (`npm run smoke` and agent LLM calls).
  This can be Ollama, Hugging Face, OpenAI, vLLM, LM Studio, or any compatible gateway.
  Typecheck/build/tests are hermetic and need no live endpoint.

## 1. Install

```bash
git clone <repo-url> && cd agent-forge
npm install
```

## 2. Configure

```bash
cp .env.example .env
```

Minimum local run (Ollama):

```ini
LLM_BASE_URL=http://127.0.0.1:11434
LLM_AUTH_TYPE=none
LLM_CHAT_COMPLETIONS_PATH=/v1/chat/completions
AGENT_PROVIDER=ollama
AGENT_MODEL=qwen2.5:3b
```

Hosted OpenAI-compatible endpoint:

```ini
LLM_BASE_URL=https://api.example.com
LLM_API_KEY=...
LLM_AUTH_TYPE=bearer
LLM_CHAT_COMPLETIONS_PATH=/v1/chat/completions
AGENT_PROVIDER=openai-compatible
AGENT_MODEL=your-model-id
```

See [CONFIGURATION.md](../CONFIGURATION.md) for the full table and defaults.

## 3. Verify (no live endpoint needed)

```bash
npm run typecheck   # strict TS, no emit
npm test            # vitest, mock-based
npm run build       # emits dist/
```

## 4. Smoke test (needs LLM endpoint)

```bash
npm run smoke
```

- **Endpoint up + valid auth**: completion logged.
- **Endpoint down / unreachable**: clear network error with the configured base URL.

## 5. Run the agent

```bash
npm run agent -- "Check the latest unread email in my inbox and summarize what needs action."
```

## 6. Where to go next

- [CONFIGURATION.md](../CONFIGURATION.md) — env vars and defaults
- [docs/manual-triage-e2e.md](./manual-triage-e2e.md) — local Gmail triage flow
- [docs/evals/README.md](./evals/README.md) — model eval runbook
- [ARCHITECTURE.md](../ARCHITECTURE.md) — system shape
