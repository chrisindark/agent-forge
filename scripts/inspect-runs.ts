#!/usr/bin/env node
/**
 * scripts/inspect-runs.ts
 *
 * Command-line inspection tool for agent runs, traces, and latency — Milestone 3 (M3).
 *
 * Features:
 * - List recent agent runs with status, latency, token usage, and estimated cost.
 * - Drill down into a specific run (`--run=<id>`) with step-by-step LLM and tool breakdown.
 * - Filter by agent name (`--agent=echo-ops`, `--agent=gmail`), failures (`--failed`), or sort by latency (`--slowest`).
 * - View aggregate statistics across runs (`--stats`).
 *
 * Usage:
 *   npx tsx scripts/inspect-runs.ts
 *   npm run inspect:runs -- --limit=20
 *   npm run inspect:runs -- --run=run-1731320000000
 *   npm run inspect:runs -- --failed
 *   npm run inspect:runs -- --slowest
 *   npm run inspect:runs -- --stats
 */

import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { RunTracer } from "../src/core/tracing/run-tracer.js";
import type { RunRecord } from "../src/core/tracing/types.js";

interface CliOptions {
  filePath: string;
  limit: number;
  runId?: string;
  failedOnly: boolean;
  agent?: string;
  slowest: boolean;
  stats: boolean;
  json: boolean;
  help: boolean;
}

function parseArgs(args: string[]): CliOptions {
  const opts: CliOptions = {
    filePath: resolve(process.cwd(), "data/runs.jsonl"),
    limit: 10,
    failedOnly: false,
    slowest: false,
    stats: false,
    json: false,
    help: false,
  };

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--failed") {
      opts.failedOnly = true;
    } else if (arg === "--slowest") {
      opts.slowest = true;
    } else if (arg === "--stats") {
      opts.stats = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg.startsWith("--limit=")) {
      const val = parseInt(arg.slice("--limit=".length), 10);
      if (!isNaN(val) && val > 0) opts.limit = val;
    } else if (arg.startsWith("--run=")) {
      opts.runId = arg.slice("--run=".length).trim();
    } else if (arg.startsWith("--agent=")) {
      opts.agent = arg.slice("--agent=".length).trim();
    } else if (arg.startsWith("--file=")) {
      opts.filePath = resolve(process.cwd(), arg.slice("--file=".length).trim());
    }
  }

  return opts;
}

function printHelp(): void {
  console.log(`
Agent Forge — Run Inspection & Observability CLI (Milestone 3)

Usage:
  npx tsx scripts/inspect-runs.ts [options]
  npm run inspect:runs -- [options]

Options:
  --limit=<n>       Maximum number of runs to display (default: 10)
  --run=<runId>     Inspect detailed timeline and steps for a specific run
  --agent=<name>    Filter by agent name (e.g. "echo-ops", "gmail")
  --failed          Filter to show only failed runs
  --slowest         Sort runs by latency duration descending
  --stats           Display aggregate summary statistics across all runs
  --file=<path>     Path to JSONL run records (default: data/runs.jsonl)
  --json            Output raw JSON instead of formatted text
  --help, -h        Show this help message

Examples:
  # View 10 most recent runs:
  npm run inspect:runs

  # Inspect a specific run with step-by-step tool timeline:
  npm run inspect:runs -- --run=run-1731320000000

  # Find slowest runs:
  npm run inspect:runs -- --slowest --limit=5

  # Show only failed runs:
  npm run inspect:runs -- --failed
`);
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatCost(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd < 0.0001) return `<$0.0001`;
  return `$${usd.toFixed(4)}`;
}

function printRunDetail(run: RunRecord): void {
  console.log("\n================================================================================");
  console.log(`RUN DETAIL: ${run.runId}`);
  console.log("================================================================================");
  console.log(`Agent:         ${run.agent}`);
  console.log(`Status:        ${run.ok ? "✅ SUCCESS" : "❌ FAILED"}`);
  if (run.error) {
    console.log(`Error:         ${run.error}`);
  }
  console.log(`Started:       ${run.startedAt}`);
  console.log(`Finished:      ${run.finishedAt}`);
  console.log(`Duration:      ${formatDuration(run.durationMs)}`);
  console.log(`Steps:         ${run.steps}`);
  console.log(
    `Total Tokens:  ${run.usage.total_tokens} (prompt: ${run.usage.prompt_tokens}, completion: ${run.usage.completion_tokens})`,
  );
  console.log(`Est. Cost:     ${formatCost(run.estimatedCostUsd)}`);

  console.log("\n--- Execution Timeline ---");
  const maxStep = Math.max(
    ...run.llmCalls.map((c) => c.step),
    ...run.toolCalls.map((c) => c.step),
    run.steps,
  );

  for (let s = 1; s <= maxStep; s++) {
    const llmCalls = run.llmCalls.filter((c) => c.step === s);
    const toolCalls = run.toolCalls.filter((c) => c.step === s);

    if (llmCalls.length === 0 && toolCalls.length === 0) continue;

    console.log(`\n[Step ${s}]`);
    for (const llm of llmCalls) {
      const cacheTag = llm.cacheInfo?.source ? `[cache: ${llm.cacheInfo.source}]` : "";
      const hashTag = llm.exactHash ? `[hash: ${llm.exactHash.slice(0, 8)}...]` : "";
      console.log(
        `  ↳ 🤖 LLM (${llm.model}): ${formatDuration(llm.latencyMs)} | ` +
          `${llm.usage.total_tokens} tokens | ${formatCost(llm.estimatedCostUsd ?? 0)} ${cacheTag} ${hashTag}`,
      );
      console.log(`     Req ID: ${llm.requestId}`);
    }

    for (const tc of toolCalls) {
      const statusIcon = tc.ok ? "✓" : "✗ FAILED";
      console.log(
        `  ↳ 🔧 Tool \`${tc.name}\`: ${statusIcon} in ${formatDuration(tc.durationMs)}${tc.error ? ` [${tc.error}]` : ""}`,
      );
    }
  }

  console.log(
    "\n================================================================================\n",
  );
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.help) {
    printHelp();
    return;
  }

  const tracer = new RunTracer({
    filePath: opts.filePath,
    maxInMemoryRecords: 1000,
  });

  if (!existsSync(opts.filePath)) {
    if (opts.json) {
      console.log(JSON.stringify({ runs: [], stats: null }));
    } else {
      console.log(`\nNo run records found at ${opts.filePath}.`);
      console.log("Run records are automatically generated when agents execute.\n");
    }
    return;
  }

  const count = await tracer.loadFromFile(opts.filePath);

  // 1. Single run inspection
  if (opts.runId) {
    const run = await tracer.getRun(opts.runId);
    if (!run) {
      console.error(`\n❌ Error: Run with ID "${opts.runId}" not found in ${opts.filePath}.\n`);
      process.exitCode = 1;
      return;
    }
    if (opts.json) {
      console.log(JSON.stringify(run, null, 2));
    } else {
      printRunDetail(run);
    }
    return;
  }

  // 2. Aggregate stats
  if (opts.stats) {
    const stats = await tracer.getStats();
    if (opts.json) {
      console.log(JSON.stringify(stats, null, 2));
      return;
    }
    console.log(
      "\n================================================================================",
    );
    console.log("                       AGENT RUNS AGGREGATE STATISTICS                          ");
    console.log("================================================================================");
    console.log(`Total Runs:        ${stats.totalRuns}`);
    console.log(
      `Success Rate:      ${stats.totalRuns > 0 ? ((stats.successfulRuns / stats.totalRuns) * 100).toFixed(1) : 0}% (${stats.successfulRuns} ok, ${stats.failedRuns} failed)`,
    );
    console.log(`Avg Latency:       ${formatDuration(stats.averageLatencyMs)}`);
    console.log(`Total Tokens:      ${stats.totalTokens.toLocaleString()}`);
    console.log(`Total Est. Cost:   ${formatCost(stats.totalCostUsd)}`);
    console.log("\nRuns by Agent:");
    for (const [agent, runs] of Object.entries(stats.runsByAgent)) {
      console.log(`  - ${agent.padEnd(24)}: ${runs} run(s)`);
    }
    console.log(
      "================================================================================\n",
    );
    return;
  }

  // 3. List runs
  const runs = await tracer.listRuns({
    agent: opts.agent,
    status: opts.failedOnly ? "failed" : undefined,
    limit: opts.limit,
  });

  if (opts.slowest) {
    runs.sort((a, b) => b.durationMs - a.durationMs);
  }

  if (opts.json) {
    console.log(JSON.stringify(runs, null, 2));
    return;
  }

  console.log("\n================================================================================");
  console.log(`  AGENT RUN TRACES (${runs.length} of ${count} total recorded)`);
  console.log("================================================================================");

  if (runs.length === 0) {
    console.log("  No runs matched the query filters.");
    console.log(
      "================================================================================\n",
    );
    return;
  }

  console.log(
    "Run ID".padEnd(26) +
      "Status".padEnd(10) +
      "Steps".padEnd(8) +
      "Latency".padEnd(12) +
      "Tokens".padEnd(12) +
      "Est. Cost".padEnd(12) +
      "Agent",
  );
  console.log("-".repeat(88));

  for (const r of runs) {
    const status = r.ok ? "✓ OK" : "✗ FAILED";
    const agentShort = r.agent.length > 20 ? r.agent.slice(0, 17) + "..." : r.agent;
    console.log(
      r.runId.padEnd(26) +
        status.padEnd(10) +
        r.steps.toString().padEnd(8) +
        formatDuration(r.durationMs).padEnd(12) +
        r.usage.total_tokens.toString().padEnd(12) +
        formatCost(r.estimatedCostUsd).padEnd(12) +
        agentShort,
    );
  }

  console.log("--------------------------------------------------------------------------------");
  console.log("💡 Tip: To inspect full step details for a run, pass: --run=<runId>");
  console.log("================================================================================\n");
}

main().catch((err) => {
  console.error("\n[Fatal Error during run inspection]:", err);
  process.exitCode = 1;
});
