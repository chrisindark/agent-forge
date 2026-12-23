/**
 * Vitest configuration.
 *
 * Tests are hermetic: the gateway is mocked (`tests/smoke.test.ts`,
 * mock-based tests), so no live LLM endpoint is needed.
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Explicit so a stray file in `dist/` or `node_modules/` can never be collected.
    include: ["tests/**/*.test.ts"],
    // Tests import `describe`/`it`/`expect` from "vitest" explicitly, so no globals.
    globals: false,
    environment: "node",
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "html"],
      include: ["src/**/*.ts"],
      // Postgres store/migrations are exercised by the opt-in Dockerized
      // Postgres integration job (`npm run test:postgres`) rather than the
      // hermetic unit run, so exclude them from the default coverage floor.
      exclude: [
        "src/**/types.ts",
        "src/**/index.ts",
        "src/smoke.ts",
        "src/agents/gmail-assistant/storage/postgres-store.ts",
        "src/agents/gmail-assistant/storage/postgres-migrations.ts",
        "dist/**",
        "tests/**",
      ],
    },
  },
});
