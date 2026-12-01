# Development

## Requirements

- Node ≥ 20 (`engines.node` in `package.json`)
- npm 10+ (any npm that shipped with Node 20/22 is fine)

## Setup

```bash
npm install
cp .env.example .env      # set GATEWAY_API_KEY when you need live runs
npm test                  # hermetic; works with no gateway at all
```

## Scripts

| Command | What it does | Needs gateway? |
| --- | --- | --- |
| `npm run typecheck` | `tsc -p tsconfig.json` over `src`, `tests`, `vitest.config.ts` — type-only, `noEmit` | no |
| `npm test` | `vitest run` (23 files / 307 tests, hermetic) | no |
| `npm run test:watch` | vitest in watch mode | no |
| `npm run test:coverage` | vitest with `@vitest/coverage-v8` | no |
| `npm run coverage:check` | compares the last coverage summary against `scripts/coverage-thresholds.mjs` | no |
| `npm run build` | `tsc -p tsconfig.build.json` → `dist/` (ESM JS + `.d.ts` + sourcemaps) | no |
| `npm run docs:check` | validates `docs/capability-evidence.json` against tests, exports, and README bullets | no |
| `npm run lint` | ESLint (flat config, type-unaware) over every `.ts` file outside build output | no |
| `npm run lint:fix` | same, applying safe autofixes | no |
| `npm run format` | Prettier `--write` over everything not in `.prettierignore` | no |
| `npm run format:check` | Prettier `--check`, used by CI | no |
| `npm run check` | the aggregate gate: `typecheck && test && build && docs:check` | no |
| `npm run smoke` | `tsx src/smoke.ts` — live single-turn probe hitting a real gateway | **yes** |
| `npm run contract:gateway` | prints the gateway's API-key/evaluation/cost OpenAPI routes for the M5 contract table | **yes** |
| `npm run eval` | classification evaluation over the fixture dataset | no |
| `npm run eval:trajectories` | deterministic trajectory assertions over recorded fixtures | no |
| `npm run studio` | embedded Studio control plane on `http://localhost:3000` | no (live runs do) |
| `npm run daemon` | continuous polling runner with backoff and a tenant lockfile | **yes** |
| `npm run auth:gmail` | interactive Gmail OAuth2 consent flow | **yes** |
| `npm run cleanup:inbox` | one-shot inbox triage run from the CLI | **yes** |
| `npm run inspect:runs` | inspect recent JSONL run records | no |
| `npm run rollback` | roll back labels applied by a previous run | **yes** |

All four gates (typecheck, test, build, docs:check — or just `npm run check`)
must pass before any commit is accepted — see
[CONTRIBUTING.md](./CONTRIBUTING.md). CI additionally runs `npm run lint` and
`npm run format:check` ahead of the aggregate gate.

## Module format — read this first (ADR 0001)

This package is **ESM** (`"type": "module"`, `module`/`moduleResolution: NodeNext`).
Consequence: **relative imports use `.js` extensions even in `.ts` sources**:

```ts
// correct — everywhere in this repo
import { ToolRegistry } from "../src/core/tools/registry.js";
import type { ToolCall } from "./types.js";

// both of these are compile errors under NodeNext
import { ToolRegistry } from "../src/core/tools/registry";     // TS2835
import { ToolCall } from "./types.ts";                         // TS5097
```

Why that works: the emitted JS is at `dist/…` with the same relative layout, so
`…/registry.js` is simultaneously correct for Node at runtime **and** resolved
by tsc to `registry.ts` at typecheck time. TypeScript never rewrites import
specifiers, so the extension must be exactly what Node's ESM resolver needs.

Bare specifiers (`zod`, `vitest/config`, `node:crypto`) need no suffix — the
`.js` rule applies only to relative paths.

## Conventions

- **File headers**: every source file opens with a JSDoc block recording its
  purpose and the original `SPEC`/`PLANS` section it implements, e.g.
  `src/core/agent-loop.ts` ("The tool-calling agent loop (SPEC §7)").
  Preserve and update these comments when behavior changes. The original
  `SPEC.md`/`PLANS.md` were consolidated into this docs set on 2026-10-20;
  `SPEC §N` citations are historical provenance, with their section→document
  mapping in [ARCHITECTURE.md](./ARCHITECTURE.md) ("Document provenance").
- **Strict TS**: `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`,
  `noFallthroughCasesInSwitch` are on. Write to them; don't weaken flags.
- **Module boundaries** (see [ARCHITECTURE.md](./ARCHITECTURE.md)): `core/`
  never imports `agents/` or `tools/gateway/`; gateway-specific fields never
  enter `core/types.ts` (they ride as `extraBody`/options injected at wiring
  time).
- **`ToolExecutor.run` never throws** — failures become structured
  `ToolOutcome`s (ADR 0003). New failure modes need a `ToolErrorCode`, not a
  throw.
- **Backticks for code, actual TypeScript in examples.** Reference symbols with
  their file when the doc is non-obvious.

## Live verification (never in CI)

Unit tests inject every network boundary. These recipes exercise the real
processes by hand; each needs a running gateway and Gmail credentials unless
noted otherwise. Dry-run still **writes** triage rows and checkpoints to
`data/tenants/{tenant}/triage.db`, and reads the real inbox — it only skips
label/archive/read mutations.

### Gateway + model

```bash
npm run smoke
```

### One daemon cycle against the real gateway

```bash
npm run daemon -- --once --dry-run --limit=1 --events=off
echo "exit=$?"   # 0 only when the cycle succeeded; a failed cycle prints the
                 # structured error and exits 1
```

### One daemon cycle with a stub model (real Gmail, no gateway spend)

`scripts/stub-gateway.mjs` is a loopback-only OpenAI-compatible stub that
answers with one fixed classification per thread. Start it in one shell, run
the real daemon in another, then stop it:

```bash
node scripts/stub-gateway.mjs &
GATEWAY_URL=http://127.0.0.1:8731 npm run daemon -- \
  --once --dry-run --limit=2 --batch=2 --events=off
kill %1
```

Expected: `Cycle #1 complete (✓ OK) ... scanned=2, processed=2 ... tokens=30`
(the token counts are synthetic) and exit `0`.

### Cron firing and graceful shutdown

```bash
timeout -s TERM 80 npm run daemon -- \
  --schedule="* * * * *" --dry-run --limit=1 --events=off
```

Expect cycles at exact minute boundaries, `Received SIGTERM`, `Daemon stopped
cleanly`, no `data/tenants/{tenant}/daemon.lock` afterwards, and exit `124`
from `timeout` (it sent the signal).

### M5 gateway contract capture

```bash
npm run contract:gateway
```

Prints the API-key/evaluation/cost paths, request-body and response schema
names, and matching component schemas from `$GATEWAY_URL/openapi.json`. Record
them in [`docs/m5-mutating-tools.md`](./docs/m5-mutating-tools.md) §3 before
writing a mutating tool.

## Testing approach

- **Hermetic by construction.** No test performs network I/O. Egress is always
  injected: `fetchImpl?` on `GatewayClient`/`LlmClient`/`createEchoOpsAgent`,
  and `LlmLike` fakes the model for the loop.
- `vitest.config.ts` pins `include: ["tests/**/*.test.ts"]`, `globals: false`
  (import `describe`/`it`/`expect` from `"vitest"` explicitly),
  `environment: "node"`.
- Behavior notes live as short comments in the test files (see
  `tests/llm-client.test.ts`, `tests/agent-loop.test.ts`) mirroring the M0/M1
  findings.
- The **live** path is never tested in CI: it is `npm run smoke` (and the
  daemon/CLI entry points). CI stays fixture-based via
  `npm run eval:trajectories` and the hermetic suites.

## Build layout

```
tsconfig.json        noEmit, includes src + tests + vitest.config.ts (typecheck/test surface)
tsconfig.build.json  extends tsconfig; noEmit:false, rootDir src, outDir dist, declarations+sourcemaps
dist/                emitted ESM + .d.ts + .map files (mirrors src/ layout)
```

`dist/` is ESM with the *same relative paths* as `src` — this is what makes the
`.js` import convention valid in both places. Nothing under `tests/` or
`vitest.config.ts` is ever emitted.

## Which file implements what

| Concern | File |
| --- | --- |
| Env validation + defaults | `src/core/config.ts` |
| Loop semantics, stop conditions | `src/core/agent-loop.ts` |
| Chat wire format, effective model, `cache_info` | `src/core/llm-client.ts` |
| Transport, auth header, timeouts, health checks | `src/core/gateway/gateway-client.ts` |
| Error mapping / Retry-After | `src/core/errors.ts` |
| Tool registration → OpenAI schema | `src/core/tools/registry.ts` |
| Arg validation, timeout, structured outcomes | `src/core/tools/executor.ts` |
| Echo Ops prompt + wiring | `src/agents/echo-ops/` |
| Run records, events, correlation, cost | `src/core/tracing/` |
| Approval gate + mutation budget | `src/core/tools/executor.ts`, `src/core/agent-loop.ts` |
| Gmail client, tools, account store | `src/tools/gmail/` |
| Triage workflow, policy, labels, rollback, daemon | `src/agents/gmail-assistant/` |
| Studio control plane + dashboard | `src/server/` |
| Evaluations and trajectory fixtures | `src/evals/` |
