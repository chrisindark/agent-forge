---
name: test-and-verify
description: Standard operating procedure for verifying Agent Forge quality gates, executing hermetic Vitest suites, typechecking, building the ESM bundle, and validating capability documentation.
---

# Testing and Verification in Agent Forge

Agent Forge requires all checks to pass cleanly before any task is marked done. Never rely on a partial test run alone.

## 1. Quality Gates (Must All Pass)

Execute the full verification gate from the repository root:

```bash
# 1. Typecheck strict TypeScript sources
npm run typecheck

# 2. Run hermetic unit test suites
npm test

# 3. Build dist/ ESM bundle and declaration files
npm run build

# 4. Check documentation capability truth
npm run docs:check

# 5. Lint and formatting (CI also enforces these)
npm run lint
npm run format:check
```

## 2. Invariants & Rules

- **Hermetic Unit Tests**: All tests in `tests/` must remain hermetic with zero live network calls. Use `fetchImpl` or mock LLMs to simulate egress.
- **Strict ESM Resolution**: Verify that TypeScript emits without errors under NodeNext. Missing `.js` extensions on relative imports will cause `TS5097` or `TS2835`.
- **Never-Throwing Invariant**: If modifying `ToolExecutor` or adding new tools, ensure tests verify that errors resolve to structured `ToolOutcome` objects rather than unhandled promise rejections.

## 3. Live Smoke Testing (Optional / Manual)

When working on gateway integration or verifying live model round-trips:

```bash
# Requires running Echo Gate gateway at GATEWAY_URL with valid GATEWAY_API_KEY
npm run smoke
```
