#!/usr/bin/env node
/**
 * scripts/run-trajectories.ts
 *
 * Command-line runner for Milestone 4 (M4) Trajectory Assertions & CI Fixtures:
 * Deterministic multi-turn agent replay and assertion evaluation without live LLM non-determinism.
 *
 * Evaluates:
 * - Chronological tool invocation sequence matches.
 * - Argument validation predicates across steps.
 * - Minimum and maximum step count bounds.
 * - Structured termination reason matches.
 * - Final assistant content pattern constraints.
 *
 * Usage:
 *   npx tsx scripts/run-trajectories.ts [options]
 *   npm run eval:trajectories -- [options]
 *
 * Options:
 *   --filter=<text>     Filter fixtures by ID or name substring
 *   --agent=<name>      Filter fixtures by agent (echo-ops, gmail-assistant)
 *   --verbose           Print detailed events for each fixture
 *   --help, -h          Show this help message
 */

import { TRAJECTORY_FIXTURES } from "../src/evals/fixtures/trajectories.js";
import { runTrajectorySuite } from "../src/evals/trajectory-runner.js";
import type { TrajectoryFixture } from "../src/evals/trajectory-types.js";

interface CliOptions {
  filter?: string;
  agent?: string;
  verbose: boolean;
  help: boolean;
}

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    verbose: false,
    help: false,
  };

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--verbose") {
      options.verbose = true;
    } else if (arg.startsWith("--filter=")) {
      options.filter = arg.slice("--filter=".length).trim().toLowerCase();
    } else if (arg.startsWith("--agent=")) {
      options.agent = arg.slice("--agent=".length).trim().toLowerCase();
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`
Agent Forge — Trajectory Assertions & Replay Runner (Milestone 4)

Usage:
  npx tsx scripts/run-trajectories.ts [options]
  npm run eval:trajectories -- [options]

Options:
  --filter=<text>    Filter fixtures by ID or name
  --agent=<agent>    Filter fixtures by agent ("echo-ops" or "gmail-assistant")
  --verbose          Print individual trace events and steps
  --help, -h         Show this help message

Available Fixtures:
${TRAJECTORY_FIXTURES.map((f) => `  - [${f.agent}] ${f.id} (${f.name})`).join("\n")}
`);
}

function formatPct(val: number): string {
  return `${(val * 100).toFixed(1)}%`;
}

async function main(): Promise<void> {
  const cliArgs = process.argv.slice(2);
  const opts = parseArgs(cliArgs);

  if (opts.help) {
    printHelp();
    return;
  }

  let fixtures: TrajectoryFixture[] = [...TRAJECTORY_FIXTURES];

  if (opts.agent) {
    fixtures = fixtures.filter((f) => f.agent.toLowerCase() === opts.agent);
    if (fixtures.length === 0) {
      console.error(`Error: No fixtures found for agent "${opts.agent}".`);
      process.exit(1);
    }
  }

  if (opts.filter) {
    fixtures = fixtures.filter(
      (f) =>
        f.id.toLowerCase().includes(opts.filter!) || f.name.toLowerCase().includes(opts.filter!),
    );
    if (fixtures.length === 0) {
      console.error(`Error: No fixtures matched filter "${opts.filter}".`);
      process.exit(1);
    }
  }

  console.log("================================================================================");
  console.log("             AGENT FORGE TRAJECTORY REPLAY & ASSERTIONS (M4)                    ");
  console.log("================================================================================");
  console.log(`Running ${fixtures.length} deterministic trajectory fixture(s)...\n`);

  const report = await runTrajectorySuite(fixtures);

  for (const res of report.results) {
    const symbol = res.passed ? "✔ PASS" : "✖ FAIL";
    console.log(`${symbol} [${res.fixtureId}]`);
    console.log(`       Name:         ${res.name}`);
    console.log(`       Tools:        [${res.actualTools.join(", ")}]`);
    console.log(
      `       Steps:        ${res.actualSteps} (within bounds: ${res.stepsWithinBounds})`,
    );
    console.log(`       Termination:  ${res.actualTerminationReason}`);

    if (opts.verbose) {
      console.log(`       Events:`);
      for (const e of res.events) {
        if (e.type === "llm_call") {
          console.log(`         • Step ${e.step}: LLM call (${e.model})`);
        } else if (e.type === "tool_call") {
          console.log(`         • Tool Call: ${e.name}`);
        } else if (e.type === "tool_result") {
          console.log(`         • Tool Result: ${e.name} (ok: ${e.ok})`);
        } else if (e.type === "run_finished") {
          console.log(`         • Run Finished: reason=${e.terminationReason}, steps=${e.steps}`);
        }
      }
    }

    if (!res.passed) {
      console.log(`       Failures:`);
      for (const fail of res.failures) {
        console.log(`         - ${fail}`);
      }
    }
    console.log("");
  }

  console.log("--------------------------------------------------------------------------------");
  console.log(
    `Summary: ${report.passed}/${report.total} passed (${formatPct(report.passRate)}) in ${report.durationMs.toFixed(1)}ms`,
  );
  console.log("================================================================================\n");

  if (report.failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Trajectory runner failed:", err);
  process.exit(1);
});
