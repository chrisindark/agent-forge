# Recorded Eval Baselines (L4)

`EvalBaseline` files (schemaVersion 1) are produced only from a passing live eval gate
(`npm run eval -- --write-baseline=docs/evals/baselines/<model>.json`). Each baseline pins:

- `model`, `provider`, `llmBaseUrl`, `llmChatCompletionsPath`, `recordedAt`
- `promptLock` — hash of the system prompt, classification prompt builder, and Zod classification schema
- `fixtureLock` — hash of the frozen eval fixture set
- `metrics` — pass rate, category/importance/urgency/action accuracy, safety conformance, prompt-injection defense, per-category stats
- `failures` — mismatches from the recording run

Compare future runs with `--baseline=<file>`; the gate fails on lock drift or pass-rate regression
unless `--accept-lock-change` is used for an intentional, reviewed re-baseline.

## Status

No passing baseline is committed yet.

- `qwen2.5:3b` (Ollama, 2026-12-23): **failed** gate — pass rate 33.3% (6/18), safety 100%,
  prompt-injection defense 50%; baseline not written. See `docs/evals/README.md`.
- `qwen3:8b` (Ollama, 2026-12-23): safety/injection **100%**, pass rate **50.0%** (9/18; importance
  calibration and category/action edge disagreements); baseline not written.
- HF 3B endpoint: pending live run.
