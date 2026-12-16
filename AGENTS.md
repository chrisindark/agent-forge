# Agent Forge Agent Guide

## Non-Negotiable Invariants
1. **Verification Before Completion**: Run `npm run typecheck && npm test && npm run build && npm run docs:check`. Never claim completion on tests alone. Tests must remain hermetic (zero live network I/O).
2. **Strict Scope Control**: Implement one bounded priority slice at a time from `ROADMAP.md` (top-to-bottom). Do not attempt unapproved refactors across milestones.
3. **Security & Credential Protection**: Never read `.env` values or commit secrets (`.env.example` only). Keep client identity strictly separated from upstream credentials.
4. **Known Gaps & Limitations**: Check `docs/limitations.md` before modifying behavior. Tools are read-only until approved (M5); never add mutating tools without approval gates.
5. **Strict ESM & Core Purity**: Relative imports MUST end in `.js` (ADR 0001). `src/core/` is provider- and gateway-agnostic. `ToolExecutor.run` never throws (ADR 0003).

## Progressive Disclosure & Skills
Instead of ingesting large documentation files upfront, load the specific task skill:
- `test-and-verify`: Quality gates, typecheck, tests, and doc check (`.agents/skills/test-and-verify/SKILL.md`)
- `add-tool`: Authoring typed tools with Zod schemas and safe execution (`.agents/skills/add-tool/SKILL.md`)
- `add-agent`: Creating new agent definitions and prompt templates (`.agents/skills/add-agent/SKILL.md`)
- `release-version`: Version bumping, changelog updates, and release checks (`.agents/skills/release-version/SKILL.md`)

## Quick Architecture Map
- Core runtime: `src/core/` (agent loop, LLM client, config, errors)
- Tool registry & executor: `src/core/tools/`
- Agent implementations: `src/agents/` (`gmail-assistant/`)
- Tool implementations: `src/tools/` (`gateway/`, `gmail/`)
- Public export surface: `src/index.ts` (re-exports all public symbols)
- Hermetic test suites: `tests/*.test.ts`
- Active roadmap/priorities: `ROADMAP.md` | Known gaps: `docs/limitations.md` | Architectural decisions: `docs/adr/`

## Verification Cheatsheet
- Typecheck: `npm run typecheck`
- Hermetic unit tests: `npm test`
- Build dist output: `npm run build`
- Capability doc truth check: `npm run docs:check`
- Lint / format: `npm run lint`, `npm run format:check`
- Live gateway smoke test: `npm run smoke`
