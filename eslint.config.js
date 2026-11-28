import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

/**
 * Flat ESLint config for the TypeScript sources, tests, and CLI harness.
 *
 * Deliberately type-unaware: `tsc` already runs in CI with `strict` on, so the
 * lint pass only needs to catch the rules the compiler cannot express.
 */
export default tseslint.config(
  {
    ignores: ["dist/**", "coverage/**", "data/**", "node_modules/**", "*.tgz"],
  },
  {
    files: ["**/*.ts"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
    },
    rules: {
      // The ESM convention (ADR 0001) is enforced by tsc; this keeps `any`
      // visible as an error rather than a warning so CI fails on regressions.
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      // Gmail tool results are published as named interfaces that extend a shared
      // shape; keep the names rather than collapsing to a type alias.
      "@typescript-eslint/no-empty-object-type": [
        "error",
        { allowInterfaces: "with-single-extends" },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", caughtErrors: "none" },
      ],
      eqeqeq: ["error", "smart"],
      "no-console": "off",
    },
  },
  {
    files: ["tests/**/*.ts"],
    rules: {
      // Fixtures and fakes legitimately traffic in `any` at the boundary.
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
  {
    files: ["scripts/**/*.ts", "src/smoke.ts"],
    rules: {
      "no-console": "off",
    },
  },
  prettier,
);
