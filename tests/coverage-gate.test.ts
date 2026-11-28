import { describe, it, expect } from "vitest";
import {
  moduleCoverage,
  thresholdShortfalls,
  evaluateCoverage,
  formatMarkdownReport,
} from "../scripts/check-coverage.mjs";

describe("CI Coverage Gate Engine (scripts/check-coverage.mjs)", () => {
  const mockSummary = {
    total: {
      lines: { total: 100, covered: 90, pct: 90 },
      statements: { total: 100, covered: 90, pct: 90 },
      functions: { total: 20, covered: 19, pct: 95 },
      branches: { total: 40, covered: 32, pct: 80 },
    },
    "/Users/project/src/core/agent.ts": {
      lines: { total: 50, covered: 45, pct: 90 },
      statements: { total: 50, covered: 45, pct: 90 },
      functions: { total: 10, covered: 10, pct: 100 },
      branches: { total: 20, covered: 16, pct: 80 },
    },
    "/Users/project/src/tools/helper.ts": {
      lines: { total: 50, covered: 45, pct: 90 },
      statements: { total: 50, covered: 45, pct: 90 },
      functions: { total: 10, covered: 9, pct: 90 },
      branches: { total: 20, covered: 16, pct: 80 },
    },
  };

  it("extracts module coverage based on file paths", () => {
    const core = moduleCoverage(mockSummary, "core");
    expect(core).toBeDefined();
    expect(core?.lines).toBe(90);
    expect(core?.functions).toBe(100);
    expect(core?.branches).toBe(80);

    const nonExistent = moduleCoverage(mockSummary, "non-existent");
    expect(nonExistent).toBeNull();
  });

  it("detects threshold shortfalls", () => {
    const failures = thresholdShortfalls(
      "test",
      { lines: 80, functions: 90, branches: 60, statements: 80 },
      { lines: 85, functions: 90, branches: 70, statements: 85 },
    );

    expect(failures).toHaveLength(3); // lines, statements, branches failed
    expect(failures.some((f: string) => f.includes("lines 80.00% < floor 85%"))).toBe(true);
    expect(failures.some((f: string) => f.includes("branches 60.00% < floor 70%"))).toBe(true);
  });

  it("evaluates complete coverage report when passing", () => {
    const result = evaluateCoverage(mockSummary, {
      global: { lines: 85, statements: 85, functions: 90, branches: 75 },
      modules: {
        core: { lines: 85, statements: 85, functions: 95, branches: 75 },
      },
    });

    expect(result.passed).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.report.global.lines?.pct).toBe(90);
    expect(result.report.modules.core?.functions?.pct).toBe(100);
  });

  it("evaluates complete coverage report when failing", () => {
    const result = evaluateCoverage(mockSummary, {
      global: { lines: 95, statements: 95, functions: 99, branches: 90 }, // higher than 90%
      modules: {
        core: { lines: 95, statements: 95, functions: 95, branches: 75 },
      },
    });

    expect(result.passed).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
  });

  it("formats markdown table for GitHub PR comments", () => {
    const result = evaluateCoverage(mockSummary, {
      global: { lines: 85, statements: 85, functions: 90, branches: 75 },
      modules: {
        core: { lines: 85, statements: 85, functions: 95, branches: 75 },
      },
    });

    const md = formatMarkdownReport(result);
    expect(md).toContain("## Coverage gate: 🟢 PASS");
    expect(md).toContain("| **Global** |");
    expect(md).toContain("| **core** |");
    expect(md).toContain("90.0%");
  });
});
