---
name: add-tool
description: Standard operating procedure for creating, typing, registering, and testing tools in Agent Forge using Zod schemas and the ToolRegistry.
---

# Authoring Tools in Agent Forge

In Agent Forge, tools are strongly typed functions defined via `ToolDef<TArgs, TResult>`. The execution harness guarantees that tools run through `ToolExecutor` without throwing unexpected exceptions.

## 1. Tool Anatomy

Tools live in `src/tools/<namespace>/` and conform to `ToolDef`:

```ts
import { z } from "zod";
import type { ToolDef } from "../../core/types.js";

const ArgsSchema = z.object({
  query: z.string().describe("Search query string"),
  limit: z.number().int().positive().optional().default(10),
});

export type SearchArgs = z.infer<typeof ArgsSchema>;

export interface SearchResult {
  matches: Array<{ id: string; snippet: string }>;
}

export function createSearchTool(client: SomeClient): ToolDef<SearchArgs, SearchResult> {
  return {
    name: "search_records",
    description: "Search system records matching a query.",
    schema: ArgsSchema,
    handler: async (args, ctx): Promise<SearchResult> => {
      // Always pass ctx.signal to network/client calls for cooperative cancellation
      const results = await client.search(args.query, args.limit, ctx.signal);
      return { matches: results };
    },
  };
}
```

## 2. Invariants & Implementation Rules

- **Strict ESM Extensions**: Import relative modules using `.js` extensions (e.g. `../../core/types.js`).
- **Never-Throwing Executor (ADR 0003)**: Handlers may throw expected errors; `ToolExecutor.run()` catches them and converts them into structured `ToolOutcome` objects (`tool_error`, `timeout`, `aborted`).
- **Signal Teardown**: Always pass `ctx.signal` to downstream async calls to honor execution timeouts and user aborts.
- **Read-Only by Default**: Tools in M0–M2 are strictly read-only. Mutating tools are deferred to M5 and require an approval gate.
- **Export & Document**: Re-export newly created tools from `src/index.ts` and document them in `API_REFERENCE.md`.

## 3. Verification

Write hermetic Vitest unit tests in `tests/<name>.test.ts`:

```bash
# Run unit tests
npm test tests/<name>.test.ts

# Ensure types and exports are clean
npm run typecheck && npm run build
```
