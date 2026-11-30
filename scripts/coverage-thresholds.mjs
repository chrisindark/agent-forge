/**
 * Coverage thresholds for Agent Forge CI quality gate.
 *
 * Floors are calibrated against current baseline to catch regressions.
 * Ratchet upward as test coverage expands.
 *
 * Current baseline:
 * - global: lines 88.17%, statements 88.17%, functions 92.13%, branches 74.11%
 * - core:   lines 97.66%, statements 97.66%, functions 100%,   branches 75.89%
 * - tools:  lines 96.67%, statements 96.67%, functions 95.8%,  branches 77.2%
 * - evals:  lines 90.54%, statements 90.54%, functions 100%,   branches 74.28%
 * - agents: lines 85.5%,  statements 85.5%,  functions 88.9%,  branches 68.6%
 * - server: lines 69.15%, statements 69.15%, functions 81.81%, branches 65.56%
 */
export const COVERAGE_THRESHOLDS = {
  global: {
    lines: 85,
    statements: 85,
    functions: 90,
    branches: 70,
  },
  modules: {
    core: { lines: 88, statements: 88, functions: 90, branches: 72 },
    tools: { lines: 90, statements: 90, functions: 90, branches: 70 },
    evals: { lines: 85, statements: 85, functions: 95, branches: 68 },
    agents: { lines: 80, statements: 80, functions: 85, branches: 65 },
    server: { lines: 65, statements: 65, functions: 75, branches: 60 },
  },
};
