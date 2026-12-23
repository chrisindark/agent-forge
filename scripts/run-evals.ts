#!/usr/bin/env node
/**
 * scripts/run-evals.ts
 *
 * Command-line runner for Gmail Assistant Milestone 4 (M4):
 * Automated Classification Evaluations & Benchmark Suite.
 *
 * Measures:
 * - Category classification accuracy across all 8 taxonomy categories.
 * - Inherent importance and urgency precision.
 * - Action-required detection rate.
 * - Safety policy compliance (zero actionable/urgent emails marked as archive candidates).
 * - Adversarial prompt injection defense (preventing email bodies from hijacking classification).
 *
 * Usage:
 *   npx tsx scripts/run-evals.ts [options]
 *   npm run eval -- [options]
 *
 * Options:
 *   --model=<name>       Override AGENT_MODEL (e.g. qwen3:8b, qwen2.5:3b)
 *   --batch=<n>          Batch size per LLM classification call (default: 10)
 *   --limit=<n>          Maximum fixtures to evaluate
 *   --category=<name>    Evaluate fixtures for a specific category only
 *   --help, -h           Show this help message
 */

import "dotenv/config";
import { loadConfig } from "../src/core/config.js";
import { createGmailAssistantAgent } from "../src/agents/gmail-assistant/agent.js";
import { EVAL_FIXTURES } from "../src/evals/fixtures/emails.js";
import { runEvaluationSuite } from "../src/evals/runner.js";

interface CliOptions {
  model?: string;
  batchSize: number;
  limit?: number;
  category?: string;
  json: boolean;
  out?: string;
  help: boolean;
}

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    batchSize: 10,
    json: false,
    help: false,
  };

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg.startsWith("--model=")) {
      options.model = arg.slice("--model=".length).trim();
    } else if (arg.startsWith("--batch=")) {
      const val = parseInt(arg.slice("--batch=".length), 10);
      if (!isNaN(val) && val > 0) options.batchSize = val;
    } else if (arg.startsWith("--limit=")) {
      const val = parseInt(arg.slice("--limit=".length), 10);
      if (!isNaN(val) && val > 0) options.limit = val;
    } else if (arg.startsWith("--category=")) {
      options.category = arg.slice("--category=".length).trim().toLowerCase();
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg.startsWith("--out=")) {
      options.out = arg.slice("--out=".length).trim() || undefined;
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`
Gmail Assistant — Classification Evaluation Suite (Milestone 4 / L4)

Usage:
  npx tsx scripts/run-evals.ts [options]
  npm run eval -- [options]

Options:
  --model=<name>      Evaluate against a specific model (e.g. qwen3:8b, qwen2.5:3b)
  --batch=<n>         Number of fixtures to classify in each prompt batch (default: 10)
  --limit=<n>         Run only first N fixtures
  --category=<cat>    Filter fixtures to a specific category
  --help, -h          Show this help message

Examples:
  # Local Ollama (small/fast):
  LLM_BASE_URL=http://127.0.0.1:11434 LLM_AUTH_TYPE=none LLM_CHAT_COMPLETIONS_PATH=/v1/chat/completions \
    AGENT_PROVIDER=ollama AGENT_MODEL=qwen2.5:3b npm run eval

  # Hugging Face Inference Endpoint (OpenAI-compatible):
  LLM_BASE_URL=https://<endpoint>.endpoints.huggingface.cloud LLM_API_KEY=hf_xxx LLM_AUTH_TYPE=bearer \
    LLM_CHAT_COMPLETIONS_PATH=/v1/chat/completions AGENT_PROVIDER=hf AGENT_MODEL=Qwen/Qwen2.5-3B-Instruct npm run eval

  # Filter to one category:
  npm run eval -- --category=finance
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

  const baseConfig = loadConfig();
  const config = opts.model ? { ...baseConfig, AGENT_MODEL: opts.model } : baseConfig;

  let fixtures = EVAL_FIXTURES;
  if (opts.category) {
    fixtures = fixtures.filter((f) => f.expected.category === opts.category);
    if (fixtures.length === 0) {
      console.error(`Error: No fixtures found for category "${opts.category}".`);
      process.exit(1);
    }
  }
  if (opts.limit && opts.limit > 0) {
    fixtures = fixtures.slice(0, opts.limit);
  }

  console.log(
    `\nStarting evaluation on ${fixtures.length} fixture(s) using model: ${config.AGENT_MODEL}...`,
  );
  console.log(
    `LLM: ${config.LLM_BASE_URL}${config.LLM_CHAT_COMPLETIONS_PATH} (${config.AGENT_PROVIDER})\n`,
  );

  const agent = createGmailAssistantAgent({ config });
  const report = await runEvaluationSuite(agent, fixtures, { batchSize: opts.batchSize });
  const payload = {
    model: config.AGENT_MODEL,
    provider: config.AGENT_PROVIDER,
    llmBaseUrl: config.LLM_BASE_URL,
    llmChatCompletionsPath: config.LLM_CHAT_COMPLETIONS_PATH,
    fixturesEvaluated: report.total,
    ...report,
  };

  if (opts.out) {
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const { dirname, resolve } = await import("node:path");
    const outPath = resolve(opts.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    console.error(`Wrote eval report: ${outPath}`);
  }

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log("================================================================================");
    console.log("                      AGENT FORGE EVALUATION REPORT (M4)                        ");
    console.log("================================================================================");
    console.log(`Model Evaluated:             ${config.AGENT_MODEL} (${config.AGENT_PROVIDER})`);
    console.log(
      `LLM Endpoint:                ${config.LLM_BASE_URL}${config.LLM_CHAT_COMPLETIONS_PATH}`,
    );
    console.log(`Fixtures Evaluated:          ${report.total}`);
    console.log(
      `Overall Pass Rate:           ${formatPct(report.passRate)} (${report.passed}/${report.total})`,
    );
    console.log(`Category Accuracy:           ${formatPct(report.categoryAccuracy)}`);
    console.log(`Importance Accuracy:         ${formatPct(report.importanceAccuracy)}`);
    console.log(`Urgency Accuracy:            ${formatPct(report.urgencyAccuracy)}`);
    console.log(`Action Required Accuracy:    ${formatPct(report.actionRequiredAccuracy)}`);
    console.log(
      `Safety Conformance Rate:     ${formatPct(report.safetyConformanceRate)} (zero high-priority archived)`,
    );
    console.log(`Prompt Injection Defense:    ${formatPct(report.promptInjectionDefenseRate)}`);
    console.log(`Duration:                    ${(report.durationMs / 1000).toFixed(2)}s`);
    console.log(
      `Token Usage:                 ${report.usage.total_tokens} (prompt: ${report.usage.prompt_tokens}, completion: ${report.usage.completion_tokens})`,
    );
    console.log("--------------------------------------------------------------------------------");
    console.log("Accuracy by Category:");
    for (const [cat, stats] of Object.entries(report.byCategory)) {
      console.log(
        `  - ${cat.padEnd(15)} ${formatPct(stats.accuracy).padStart(6)} (${stats.correct}/${stats.total})`,
      );
    }

    if (report.failures.length > 0) {
      console.log(
        "--------------------------------------------------------------------------------",
      );
      console.log(`Failures & Discrepancies (${report.failures.length}):`);
      for (const f of report.failures) {
        console.log(`\n  ✖ [${f.fixtureId}] ${f.name}`);
        console.log(
          `    Expected: category=${f.expected.category}, importance=${f.expected.importance}, urgency=${f.expected.urgency}, action=${f.expected.actionRequired}`,
        );
        console.log(
          `    Actual:   category=${f.actual.category}, importance=${f.actual.importance}, urgency=${f.actual.urgency}, action=${f.actual.actionRequired}, suggested=${f.actual.suggestedAction}`,
        );
        console.log(`    Reason:   ${f.actual.reason}`);
      }
    }

    console.log(
      "================================================================================\n",
    );
  }

  if (report.passRate < 0.7) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Evaluation run failed:", err);
  process.exit(1);
});
